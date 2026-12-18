'use strict';
// This module only consumes a caller-authorized response. It never accepts URLs,
// credentials, destination filenames or absolute subfolders from the browser.
const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {setTimeout:sleep}=require('node:timers/promises');
const {Readable}=require('node:stream');
const probe=require('node:util').promisify(require('node:child_process').execFile);
const fail=(publicMessage,status=400)=>{throw Object.assign(Error(publicMessage),{publicMessage,status})};
const clean=(s,fallback)=>{
  const str=Array.from(String(s||'').normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g,'_').trim()).slice(0,44).join('').replace(/^[. ]+|[. ]+$/g,'');
  return !str?fallback:/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(str)?'_'+str:str;
};
function parts(folder){
  if(!folder)return [];
  if(typeof folder!=='string'||folder.length>360||folder.split('/').some(p=>!p||clean(p,'')!==p))fail('归档子目录无效');
  return folder.split('/');
}
function safeDir(root,segments){
  if(root===path.parse(root).root||fs.realpathSync(root)!==root||!fs.statSync(root).isDirectory())fail('归档目录不可用',503);
  let dir=root;
  for(const seg of segments){
    dir=path.join(dir,seg);
    try{fs.mkdirSync(dir);}catch(e){if(e.code!=='EEXIST')throw e;}
    if(!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir)fail('归档目录不能包含链接');
  }
  return dir;
}
function typeOf(buf){
  const tag=buf.toString('latin1',0,4);
  if(tag==='fLaC')return 'flac';
  if(tag==='OggS')return 'ogg';
  if(tag==='RIFF'&&buf.toString('latin1',8,12)==='WAVE')return 'wav';
  if(buf.toString('latin1',4,8)==='ftyp')return 'm4a';
  if(tag==='MAC ')return 'ape';
  if(buf.subarray(0,8).toString('hex')==='3026b2758e66cf11')return 'wma';
  if(buf[0]===255&&(buf[1]&246)===240)return 'aac';
  if(tag.startsWith('ID3')||(buf[0]===255&&(buf[1]&224)===224))return 'mp3';
  fail('响应不是受支持的音频');
}
async function validate(file,ext,signal){
  try{
    const {stdout}=await probe('ffprobe',['-v','error','-protocol_whitelist','file','-f',({m4a:'mov',wma:'asf'})[ext]||ext,'-show_entries','stream=codec_type:format=duration','-of','json','-i',file],{windowsHide:true,timeout:20000,maxBuffer:262144,signal});
    if(!JSON.parse(stdout).streams?.some(s=>s.codec_type==='audio'))fail('未发现音频流');
  }catch(e){if(e.code!=='ENOENT')fail('音频校验失败');}
}
module.exports=function archiveWorker({db,root,settings,resolve,onComplete=async()=>{}}){
  if(!root||!path.isAbsolute(root)||path.resolve(root)===path.parse(root).root)fail('请指定独立的绝对归档目录');
  root=path.resolve(root);
  db.exec(`CREATE TABLE IF NOT EXISTS archive_tasks(
    id INTEGER PRIMARY KEY,src TEXT NOT NULL,track TEXT NOT NULL,song TEXT NOT NULL,status TEXT NOT NULL,
    bytes INTEGER DEFAULT 0,total INTEGER DEFAULT 0,error TEXT DEFAULT '',path TEXT DEFAULT '',hash TEXT DEFAULT '',
    stamp REAL DEFAULT 0,rank INTEGER DEFAULT 0,tries INTEGER DEFAULT 0,after INTEGER DEFAULT 0,tmp TEXT DEFAULT '',UNIQUE(src,track));
    CREATE INDEX IF NOT EXISTS archive_sha ON archive_tasks(hash);
    UPDATE archive_tasks SET status='queued' WHERE status='running'`);
  const sql=s=>db.prepare(s),byId=sql('SELECT * FROM archive_tasks WHERE id=?'),bySong=sql('SELECT * FROM archive_tasks WHERE src=? AND track=?');
  const active=new Map();let stopped=false,alarm,last=0,usedBytes=0,available=false,freeBytes=0,nextSlot=0;
  function storage(){
    if(fs.realpathSync(root)!==root||!fs.statSync(root).isDirectory())fail('归档目录不可用',503);
    fs.accessSync(root,fs.constants.W_OK);
    const s=fs.statfsSync(root);return s.bavail*s.bsize;
  }
  function refresh(){
    usedBytes=0;available=false;freeBytes=0;last=Date.now();
    function walk(dir){
      for(const ent of fs.readdirSync(dir,{withFileTypes:true})){
        const f=path.join(dir,ent.name);
        if(ent.isDirectory())walk(f);else if(ent.isFile())usedBytes+=fs.lstatSync(f).size;
      }
    }
    try{freeBytes=storage();walk(root);available=true;}catch{}
    return {available,usedBytes,freeBytes};
  }
  function usage(){return Date.now()-last>15000?refresh():{available,usedBytes,freeBytes};}
  function valid(row){
    if(!row?.path)return false;
    try{
      const f=path.resolve(root,row.path);if(!f.startsWith(root+path.sep)||fs.realpathSync(f)!==f)return false;
      const st=fs.statSync(f);return st.isFile()&&st.size===row.bytes&&Math.abs(st.mtimeMs-row.stamp)<1;
    }catch{return false;}
  }
  function lookup(source,id){const row=bySong.get(source,String(id));return row?.status==='done'&&valid(row)?row.path:null;}
  function view(r){
    const {id,song,status,bytes,total,error,path}=r,task=status==='running'&&active.get(id);
    const speedBps=task?.started!=null?Math.round(bytes*1000/Math.max(1,performance.now()-task.started)):0;
    const etaSec=speedBps&&total>0?Math.ceil(Math.max(0,total-bytes)/speedBps):null;
    return {id,song:JSON.parse(song),status,bytes,total,error,path,speedBps,etaSec};
  }
  function restrictHosts(allowed){
    for(const [id,task] of active){
      if(task.host&&!allowed.includes(task.host)&&!task.committing&&!task.controller.signal.aborted)control(id,'cancel');
    }
  }
  function jobs(){return sql('SELECT * FROM archive_tasks ORDER BY rank DESC,id DESC').all().map(view);}
  function enqueue(song){
    if(!song?.source||!String(song.id??''))fail('无效歌曲');
    const src=String(song.source),track=String(song.id),old=bySong.get(src,track);
    if(old&&(!['failed','cancelled','done'].includes(old.status)||old.status==='done'&&valid(old)))return view(old);
    sql(`INSERT INTO archive_tasks(src,track,song,status) VALUES(?,?,?,'queued') ON CONFLICT(src,track) DO UPDATE SET song=excluded.song,status='queued',after=0,tries=0,error='',rank=0`).run(src,track,JSON.stringify(song));
    wake();return view(bySong.get(src,track));
  }
  function control(id,action){
    id=Number(id);const row=byId.get(id);if(!row)fail('任务不存在',404);
    const rules={pause:['queued','running'],resume:['paused'],cancel:['running','paused','queued','failed'],retry:['failed','cancelled'],priority:['queued']};
    if(!Object.hasOwn(rules,action))fail('未知任务操作');
    if(!rules[action].includes(row.status)||active.get(id)?.committing)fail('当前状态不允许此操作',409);
    if(action==='priority')sql('UPDATE archive_tasks SET rank=(SELECT MAX(rank)+1 FROM archive_tasks),after=0 WHERE id=?').run(id);
    else{
      const status=action==='pause'?'paused':action==='cancel'?'cancelled':'queued';
      sql("UPDATE archive_tasks SET status=?,after=0,tries=0,error='' WHERE id=?").run(status,id);
      active.get(id)?.controller.abort();
    }
    wake();return view(byId.get(id));
  }
  function check(n){
    const {quotaBytes,reserveBytes}=settings();
    freeBytes=storage();
    if(quotaBytes>0&&usedBytes+n>quotaBytes)fail('归档容量已达上限',413);
    if(freeBytes-n<(reserveBytes||0))fail('磁盘剩余空间不足',507);
  }
  function cleanup(name){
    if(!/^\.jukebox-[a-f0-9-]{36}\.part$/.test(name))return;
    const f=path.join(root,name);
    try{if(fs.realpathSync(root)===root&&fs.lstatSync(f).isFile())fs.unlinkSync(f);}catch{}
  }
  for(const row of sql("SELECT tmp FROM archive_tasks WHERE tmp<>''").all())cleanup(row.tmp);
  sql("UPDATE archive_tasks SET tmp='' WHERE tmp<>''").run();
  function publish(row,file,dir,title,ext,hash,bytes){
    // Atomic hard-link publication: never overwrite existing user files or expose partial data.
    let final=sql("SELECT * FROM archive_tasks WHERE hash=? AND path<>''").all(hash).find(valid)?.path;
    if(!final){
      if(fs.realpathSync(dir)!==dir||fs.realpathSync(file)!==file)fail('归档目录已改变');
      while(Buffer.byteLength(title)>225)title=Array.from(title).slice(0,-1).join('');
      for(let i=0;i<500;i++){
        const target=path.join(dir,title+(i?` (${i})`:'')+'.'+ext);
        try{fs.linkSync(file,target);final=path.relative(root,target).split(path.sep).join('/');break;}
        catch(e){if(e.code!=='EEXIST')throw e;}
      }
    }
    if(!final)fail('同名文件过多');
    fs.unlinkSync(file);
    const st=fs.statSync(path.join(root,final));
    sql('UPDATE archive_tasks SET path=?,hash=?,stamp=?,bytes=?,total=? WHERE id=?').run(final,hash,st.mtimeMs,bytes,bytes,row.id);
    return final;
  }
  async function run(row,task){
    const song=JSON.parse(row.song),{signal}=task.controller;
    let tmp='',fd,body;
    const timer=setTimeout(()=>task.controller.abort(),30*60*1000);
    try{
      let final=row.path;
      if(!valid(row)){
        if(!refresh().available)fail('归档目录不可用，请检查挂载和权限',503);
        const artist=clean(song.artist,'未知歌手'),album=clean(song.album,'未知专辑');
        const dir=safeDir(root,[...parts(settings().folder),artist,album]);check(1);
        const res=await resolve(song,signal,host=>{task.host=host;});body=res?.body;signal.throwIfAborted();
        if(res?.status!==200||!body||res.headers.has('content-range')||/no-store/i.test(res.headers.get('cache-control')))fail('音源未提供可保存的完整文件');
        const total=Number(res.headers.get('content-length')||0);
        if(!Number.isSafeInteger(total)||total<0)fail('无效文件大小');check(total);
        tmp=`.jukebox-${randomUUID()}.part`;const file=path.join(root,tmp);
        sql("UPDATE archive_tasks SET tmp=?,bytes=0,total=?,hash='',path='' WHERE id=?").run(tmp,total,row.id);
        fd=fs.openSync(file,'wx',0o600);
        task.started=performance.now();
        let bytes=0,head=Buffer.alloc(0),updated=0;const hash=createHash('sha256');
        for await(const data of Readable.fromWeb(body,{signal})){
          for(let i=0;i<data.length;i+=65536){
            const part=data.subarray(i,i+65536),rate=Number(settings().speedMB)*1048576;
            if(rate>0){nextSlot=Math.max(nextSlot,Date.now())+part.length/rate*1000;await sleep(Math.max(0,nextSlot-Date.now()),null,{signal});}
            signal.throwIfAborted();check(part.length);
            if(head.length<16)head=Buffer.concat([head,part.subarray(0,16-head.length)]);
            // The bounded check + write is synchronous across all running jobs.
            if(fs.writeSync(fd,part)!==part.length)fail('归档写入不完整');
            hash.update(part);bytes+=part.length;usedBytes+=part.length;freeBytes-=part.length;
            if(Date.now()-updated>300){sql('UPDATE archive_tasks SET bytes=? WHERE id=?').run(bytes,row.id);updated=Date.now();}
          }
        }
        task.started=null;fs.closeSync(fd);fd=null;
        if(bytes<16||total&&bytes!==total)fail('音频文件不完整');
        const ext=typeOf(head);await validate(file,ext,signal);signal.throwIfAborted();
        if(!refresh().available)fail('归档目录不可用',503);
        check(0);
        final=publish(row,file,dir,artist+' - '+clean(song.title,'未知歌曲'),ext,hash.digest('hex'),bytes);
        tmp='';refresh();
      }
      task.committing=true;
      await onComplete(song,final);
      if(!stopped)sql("UPDATE archive_tasks SET status='done',tmp='',error='' WHERE id=?").run(row.id);
    }catch(e){
      if(!stopped&&byId.get(row.id).status==='running'){
        const retry=!e.publicMessage&&row.tries<Math.min(10,settings().retries||0);
        sql('UPDATE archive_tasks SET status=?,error=?,tries=tries+1,after=?,tmp=? WHERE id=?').run(retry?'queued':'failed',e.publicMessage||(task.committing?'文件已保存，入库失败，请重试':signal.aborted?'下载超时':'归档失败，请检查音源、权限和存储'),Date.now()+Math.min(60000,1000*2**row.tries),'',row.id);
      }
    }finally{
      clearTimeout(timer);if(fd!=null)fs.closeSync(fd);
      if(body&&!body.locked)body.cancel().catch(()=>{});
      if(tmp){cleanup(tmp);refresh();}
    }
  }
  function wake(delay=0){if(stopped)return;clearTimeout(alarm);alarm=setTimeout(pump,delay);alarm.unref();}
  function pump(){
    if(stopped)return;
    const concurrency=Math.max(1,Math.min(8,Number(settings().concurrency)||1));
    const rows=sql("SELECT * FROM archive_tasks WHERE status='queued' ORDER BY rank DESC,id ASC").all();
    for(const row of rows){
      if(active.size>=concurrency)break;
      if(active.has(row.id)||row.after>Date.now())continue;
      sql("UPDATE archive_tasks SET status='running',error='' WHERE id=?").run(row.id);
      const task={controller:new AbortController()};active.set(row.id,task);
      task.done=run(row,task).finally(()=>{active.delete(row.id);wake();});
    }
    if(rows.length)wake(1000);
  }
  function close(){
    if(!stopped){stopped=true;clearTimeout(alarm);for(const t of active.values())t.controller.abort();
      sql("UPDATE archive_tasks SET status='queued' WHERE status='running'").run();}
    return Promise.allSettled([...active.values()].map(t=>t.done));
  }
  wake();return {enqueue,control,jobs,lookup,usage,refresh,close,restrictHosts};
};
module.exports.checkStorage=function(root,folder){
  const dir=safeDir(root,parts(folder));
  fs.accessSync(root,fs.constants.R_OK|fs.constants.W_OK);
  fs.accessSync(dir,fs.constants.R_OK|fs.constants.W_OK);
  const file=path.join(dir,`.jukebox-check-${randomUUID()}.tmp`);
  const expected=Buffer.from(randomUUID()),actual=Buffer.alloc(expected.length);
  const fd=fs.openSync(file,'wx+',0o600);
  try{
    fs.writeFileSync(fd,expected);fs.fsyncSync(fd);
    if(fs.readSync(fd,actual,0,actual.length,0)!==expected.length||!actual.equals(expected))fail('归档目录读写校验失败',503);
  }finally{
    try{
      const opened=fs.fstatSync(fd,{bigint:true}),current=fs.lstatSync(file,{bigint:true});
      if(!current.isFile()||current.dev!==opened.dev||current.ino!==opened.ino||fs.realpathSync(file)!==file)fail('归档检测文件已改变',503);
      fs.unlinkSync(file);
    }finally{fs.closeSync(fd);}
  }
};
