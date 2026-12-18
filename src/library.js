'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {pipeline} = require('node:stream/promises');
const exec = promisify(execFile);
const hash = text => createHash('sha256').update(text).digest('hex');
const formats = {'.mp3':'mp3','.wav':'wav','.flac':'flac','.ape':'ape','.ogg':'ogg','.opus':'ogg','.m4a':'mov','.aac':'aac','.wma':'asf'};
const mediaTypes = {mp3:'audio/mpeg',wav:'audio/wav',mov:'audio/mp4',aac:'audio/aac'};
const fail = (code,msg) => { throw Object.assign(new Error(msg),{status:code}); };
const bodyText = value => typeof value==='string' ? value.trim().slice(0,256) : '';
const relative = (base,file) => path.relative(base,file).split(path.sep).join('/');
function within(base,file) {
  const r=path.relative(base,file);
  return !path.isAbsolute(r) && r!=='..' && !r.startsWith('..'+path.sep);
}
function safeCover(value,id) {
  if(!value || value==='/api/library/cover/'+id) return value;
  try {
    const url=new URL(value);
    if(!url.username && !url.password && !url.port && ['http:','https:'].includes(url.protocol) && /(^|\.)(music\.126\.net|gtimg\.cn|y\.qq\.com|qpic\.cn)$/i.test(url.hostname)) {
      url.protocol='https:'; return url.href;
    }
  } catch {}
  return '';
}
// Explicit demuxer and protocol restrictions prevent a disguised playlist from opening remote resources.
function input(file) {return ['-protocol_whitelist','file','-f',formats[path.extname(file).toLowerCase()],'-i',file];}
async function probe(file) {
  const {stdout}=await exec('ffprobe',['-v','error','-show_entries','format=duration:format_tags=title,artist,album:stream=codec_type,codec_name:stream_disposition=attached_pic','-of','json',...input(file)],{timeout:15000,maxBuffer:512*1024,windowsHide:true});
  const info=JSON.parse(stdout), audio=info.streams?.find(s=>s.codec_type==='audio');
  const tags=Object.fromEntries(Object.entries(info.format?.tags||{}).map(([name,value])=>[name.toLowerCase(),value]));
  if(!audio)throw Error('missing audio stream');
  return {codec:audio.codec_name,duration:Math.round(Number(info.format?.duration)||0),title:bodyText(tags.title),artist:bodyText(tags.artist),album:bodyText(tags.album),picture:info.streams.some(s=>s.disposition?.attached_pic===1)};
}
async function stream(req,res,file,mime) {
  const fd=await fs.promises.open(file,'r');
  try {
    const {size}=await fd.stat();let start=0,end=size-1;
    const headers={'Content-Type':mime,'Accept-Ranges':'bytes','Cache-Control':'private, no-cache','X-Content-Type-Options':'nosniff'};
    if(req.headers.range) {
      const m=/^bytes=(\d*)-(\d*)$/i.exec(req.headers.range);
      if(m&&m[1]) { start=Number(m[1]); if(m[2])end=Math.min(end,Number(m[2])); }
      else if(m&&m[2])start=Math.max(0,size-Number(m[2]));
      else start=size;
      if(start>end){res.writeHead(416,{'Content-Range':`bytes */${size}`});res.end();return;}
      headers['Content-Range']=`bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length']=end-start+1;
    res.writeHead(req.headers.range?206:200,headers);
    if(req.method==='HEAD'||!size){res.end();return;}
    await pipeline(fd.createReadStream({start,end,autoClose:false}),res);
  } finally {await fd.close();}
}
// Scanned keys are always relative. A leading slash reserves a distinct DB
// namespace, never an actual filesystem path, without changing existing IDs.
const ARCHIVE='/archive/';
function matchKey(t){
  if(!t||!Number.isSafeInteger(t.duration)||t.duration<=0)return null;
  const fields=[t.title,t.artist,t.album].map(v=>typeof v==='string'?v.trim().normalize('NFC').toLowerCase():'');
  if(fields.some(v=>!v||['未知曲目','未知歌手','未知专辑','unknown','unknown artist','unknown album'].includes(v)))return null;
  return JSON.stringify([...fields,t.duration]);
}
module.exports=function library({db,json,readBody,root,dataDir,search,archiveRoot}) {
  const base=path.resolve(root||'/music'),cache=path.join(dataDir,'local-media');
  if(archiveRoot&&!path.isAbsolute(archiveRoot))throw Error('归档目录必须是绝对路径');
  const archive=archiveRoot?path.resolve(archiveRoot):null;
  if(archive&&(within(archive,base)||within(archive,path.resolve(dataDir))))throw Error('归档目录不能包含音乐根目录或数据目录');
  if(within(base,path.resolve(cache)))throw Error('本地音乐目录不能包含点歌服务的数据目录');
  db.exec(`CREATE TABLE IF NOT EXISTS music_library(id TEXT PRIMARY KEY, file TEXT NOT NULL UNIQUE, stamp TEXT NOT NULL, metadata TEXT NOT NULL, edits TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS music_library_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1), folder TEXT NOT NULL);`);
  const lookup=db.prepare('SELECT * FROM music_library WHERE id=?');
  const all=db.prepare('SELECT * FROM music_library ORDER BY file COLLATE NOCASE');
  const put=db.prepare(`INSERT INTO music_library(id,file,stamp,metadata) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,stamp=excluded.stamp`);
  const remove=db.prepare('DELETE FROM music_library WHERE id=?');
  let folder=db.prepare('SELECT folder FROM music_library_scope').get()?.folder||'', scanning=false,error='',processed=0;
  function localFile(rel) {
    if(rel.startsWith(ARCHIVE))return archiveFile(rel.slice(ARCHIVE.length));
    const full=path.resolve(base,rel);
    if(!within(base,full)||(archive&&within(archive,full))||fs.realpathSync(full)!==full) fail(400,'目录不能包含软链接或越过音乐根目录');
    return full;
  }
  function archiveFile(rel){
    if(!archive)fail(403,'未配置归档目录');
    if(typeof rel!=='string'||!rel||/[\0:\\]/.test(rel)||rel.split('/').some(s=>!s||s==='.'||s==='..'))fail(400,'归档路径无效');
    const full=path.resolve(archive,rel);
    if(!within(archive,full)||!formats[path.extname(full).toLowerCase()])fail(400,'归档音乐文件无效');
    let dir=archive;
    if(fs.realpathSync(dir)!==dir)fail(400,'归档目录不能包含软链接');
    for(const part of rel.split('/')){
      dir=path.join(dir,part);
      if(fs.lstatSync(dir).isSymbolicLink())fail(400,'归档路径不能包含软链接');
    }
    if(fs.realpathSync(full)!==full)fail(400,'归档路径不能包含软链接');
    return full;
  }
  function song(row) {
    if(!row)return null;
    const {title,artist,album,cover,duration}=JSON.parse(row.metadata);
    return {source:'local',id:row.id,title,artist,album,cover,duration,filename:path.basename(row.file),...JSON.parse(row.edits),...(row.file.startsWith(ARCHIVE)?{archived:true}:{})};
  }
  function find(id){return song(lookup.get(String(id)));}
  function findArchive(rel){
    if(!archive||typeof rel!=='string')return null;
    const id=hash(ARCHIVE+rel);
    return available(id)?find(id):null;
  }
  let matchIndex=null;
  function findMatch(candidate){
    const key=matchKey(candidate);if(!key)return null;
    if(!matchIndex){
      matchIndex=new Map();
      for(const row of all.iterate()){
        const k=matchKey(song(row));if(!k)continue;
        matchIndex.set(k,matchIndex.has(k)?null:row.id);
      }
    }
    const id=matchIndex.get(key);
    return id&&available(id)?find(id):null;
  }
  async function importArchive(rel,source={}){
    const file=archiveFile(rel),st=fs.statSync(file);
    if(!st.isFile()||!st.size)fail(400,'归档歌曲为空或不是普通文件');
    const dbPath=ARCHIVE+rel,id=hash(dbPath),stamp=hash(`${st.size}:${st.mtimeMs}:`);
    let info={};
    try{info=await probe(file);}catch(e){if(e.code!=='ENOENT')fail(422,'FFprobe 未识别到有效音频');}
    const after=fs.statSync(archiveFile(rel));
    if(after.size!==st.size||after.mtimeMs!==st.mtimeMs||after.ino!==st.ino)fail(409,'归档文件在导入时发生变化');
    const meta={title:info.title||bodyText(source.title)||path.parse(file).name,
      artist:info.artist||bodyText(source.artist)||'未知歌手',album:info.album||bodyText(source.album)||'未知专辑',
      duration:info.duration||(Number.isSafeInteger(source.duration)&&source.duration>0?source.duration:0),
      cover:info.picture?'/api/library/cover/'+id:safeCover(source.cover,id)||'',side:'',codec:info.codec||'',retryProbe:!info.codec};
    put.run(id,dbPath,stamp,JSON.stringify(meta));matchIndex=null;
    return find(id);
  }
  function available(id){
    try{
      const r=lookup.get(String(id));if(!r)return false;
      const file=localFile(r.file),st=fs.statSync(file);
      fs.accessSync(file,fs.constants.R_OK);
      return st.isFile()&&hash(`${st.size}:${st.mtimeMs}:${JSON.parse(r.metadata).side}`)===r.stamp;
    }catch{return false;}
  }
  function list(q='') {
    const words=String(q).trim().toLowerCase().split(/\s+/);
    return all.all().map(song).filter(t=>{const haystack=[t.title,t.artist,t.album,t.filename].join(' ').toLowerCase();return words.every(w=>haystack.includes(w));});
  }
  async function scan(dir) {
    const next=new Map(),skipped=new Set();let unreadable=0,noProbe=false;
    function skip(rel,err){
      if(!['EACCES','EPERM','ENOENT','ESTALE','EIO'].includes(err.code))throw err;
      skipped.add(rel);
    }
    function protectedPath(file){
      if(skipped.has(file))return true;
      for(let i=file.lastIndexOf('/');i>0;i=file.lastIndexOf('/',i-1)){
        if(skipped.has(file.slice(0,i)))return true;
      }
      return false;
    }
    async function walk(at) {
      const directory=relative(base,at);
      let entries;
      try{
        localFile(directory);
        entries=await fs.promises.readdir(at,{withFileTypes:true});
      }catch(err){
        if(at===dir)throw err; // Never replace the index when the selected root fails.
        return skip(directory,err);
      }
      const sidecar=entries.find(e=>e.isFile()&&/^(cover|folder|front)\.(jpe?g|png)$/i.test(e.name));
      for(const e of entries) {
        if(e.isSymbolicLink()||e.name.startsWith('.'))continue;
        const file=path.join(at,e.name);
        if(e.isDirectory()){if(file!==archive)await walk(file);continue;}
        const ext=path.extname(e.name).toLowerCase();
        if(!e.isFile()||!formats[ext])continue;
        const rel=relative(base,file),id=hash(rel),old=lookup.get(id);
        let st;
        try{
          st=await fs.promises.stat(localFile(rel));
          if(!st.size||!st.isFile())continue;
          await fs.promises.access(file,fs.constants.R_OK);
        }catch(err){skip(rel,err);continue;}
        const side=sidecar?relative(base,path.join(at,sidecar.name)):'';
        const stamp=hash(`${st.size}:${st.mtimeMs}:${side}`);processed++;
        if(old?.stamp===stamp&&!JSON.parse(old.metadata).retryProbe){next.set(id,old);continue;}
        let info={};
        if(!noProbe)try{info=await probe(file);}catch(err){if(err.code==='ENOENT')noProbe=true;else unreadable++;}
        const parts=path.parse(e.name).name.replace(/^\d+[ ._-]+/,'').split(/\s+-\s+/);
        const meta={title:info.title||parts.at(-1)||e.name,artist:info.artist||parts.slice(0,-1).join(' - ')||'未知歌手',album:info.album||(at===dir?'未知专辑':path.basename(at)),duration:info.duration||0,cover:side||info.picture?'/api/library/cover/'+id:'',side,codec:info.codec||'',retryProbe:!info.codec};
        next.set(id,{file:rel,stamp,metadata:JSON.stringify(meta)});
      }
    }
    await walk(dir);
    const scope=relative(base,dir);
    db.exec('BEGIN IMMEDIATE');
    try {
      for(const {id,file} of all.all())if(!file.startsWith(ARCHIVE)&&!next.has(id)&&!protectedPath(file))remove.run(id);
      for(const [id,r] of next)put.run(id,r.file,r.stamp,r.metadata);
      db.prepare('INSERT OR REPLACE INTO music_library_scope VALUES(1,?)').run(scope);
      db.exec('COMMIT');folder=scope;matchIndex=null;
    } catch(e){db.exec('ROLLBACK');throw e;}
    error=[skipped.size?`跳过 ${skipped.size} 个无法读取的目录或文件，已保留对应索引`:'',
      noProbe?'缺少 ffprobe，已按文件名入库':unreadable?`${unreadable} 首未解析出音频标签，已使用文件名`:''].filter(Boolean).join('；');
  }
  const jobs=new Map();
  // Transcodes and embedded covers live in the data volume, never next to the music files.
  async function convert(file,row,picture) {
    const type=picture?'jpg':'mp3';
    // Do not reuse MP3s made with the old -fs limit: FFmpeg can exit successfully on truncation.
    const name=hash((picture?'':'mp3-v2:')+row.id+row.stamp)+'.'+type;
    const target=path.join(cache,name);
    if(jobs.has(name))return jobs.get(name);
    if(fs.existsSync(target)){const now=new Date();fs.utimesSync(target,now,now);return target;}
    if(jobs.size>=3)fail(503,'转码繁忙，请稍后重试');
    const job=(async()=>{
      await fs.promises.mkdir(cache,{recursive:true});
      const tmp=path.join(cache,randomUUID()+'.'+type);
      try {
        const options=picture?['-map','0:v:0','-frames:v','1','-vf','scale=480:480:force_original_aspect_ratio=decrease','-f','image2','-update','1']:['-map','0:a:0','-vn','-map_metadata','-1','-c:a','libmp3lame','-b:a','192k','-ac','2','-ar','44100'];
        // Keep the emergency disk cap above the acceptance limit so a capped
        // output can never be mistaken for a complete, cacheable MP3.
        if(!picture)options.push('-fs',String(257*1024*1024));
        await exec('ffmpeg',['-v','error','-nostdin',...input(file),...options,tmp],{timeout:picture?30000:180000,windowsHide:true});
        const size=fs.statSync(tmp).size;if(!size||size>=268435456)fail(422,'媒体文件为空或超过转码限制');
        await fs.promises.rename(tmp,target);
        let total=0;
        const files=fs.readdirSync(cache).filter(f=>/^[a-f0-9]{64}\.(mp3|jpg)$/.test(f)).map(f=>({f,...fs.statSync(path.join(cache,f))})).sort((a,b)=>b.mtimeMs-a.mtimeMs);
        for(const f of files){total+=f.size;if(total>1073741824&&f.f!==name&&!jobs.has(f.f))try{fs.unlinkSync(path.join(cache,f.f));}catch{}}
        return target;
      } finally {await fs.promises.rm(tmp,{force:true});}
    })();
    jobs.set(name,job);
    try{return await job;}finally{jobs.delete(name);}
  }
  async function handle(req,res,p,user){
    const admin=p==='/api/admin/library'||p.startsWith('/api/admin/library/');
    if(!admin&&!p.startsWith('/api/library/'))return false;
    const send=(status,obj)=>{json(res,status,obj);return true;};
    try {
      const method=req.method;
      if(admin&&!['owner','admin'].includes(user?.role))fail(403,'需要管理员权限');
      if(p==='/api/admin/library'&&method==='GET'){
        const q=new URL(req.url,'http://localhost').searchParams.get('q')||'';
        return send(200,{songs:list(q),folder,scanning,processed,error,total:db.prepare('SELECT COUNT(*) AS n FROM music_library').get().n});
      }
      if(p==='/api/admin/library/scan'&&method==='POST'){
        const data=await readBody(req),rel=data.folder===undefined?folder:data.folder;
        if(typeof rel!=='string'||rel.includes('\0')||/[:\\]/.test(rel)||rel.startsWith('/')||rel.split('/').includes('..'))fail(400,'只能填写音乐根目录下的相对目录');
        if(rel!==folder&&user.role!=='owner')fail(403,'只有超级管理员可修改目录');
        if(scanning)fail(409,'已有扫描任务');
        const dir=localFile(rel);if(!fs.statSync(dir).isDirectory())fail(400,'音乐目录无效');
        scanning=true;processed=0;error='';
        scan(dir).catch(()=>{error='扫描失败，保留原有曲库。请检查文件权限和挂载状态。';}).finally(()=>{scanning=false;});
        return send(202,{ok:true,scanning:true});
      }
      if(p==='/api/admin/library/scrape'&&method==='POST'){
        const b=await readBody(req), t=find(b.id);if(!t)fail(404,'歌曲不存在');
        const q=bodyText(b.q)||[t.artist==='未知歌手'?'':t.artist,t.title].join(' ').trim();
        let candidates;try{ candidates=await search(q); } catch{ fail(502,'在线刮削暂时不可用'); }
        return send(200,{candidates:candidates.filter(c=>c.source!=='local').slice(0,12).map(c=>({...c,cover:safeCover(c.cover,t.id)||''}))});
      }
      if(admin&&method==='PATCH'){
        const b=await readBody(req),id=p.split('/').pop(),r=lookup.get(id);if(!r)fail(404,'歌曲不存在');
        const edits=JSON.parse(r.edits);
        for(const k of ['title','artist','album'])if(Object.hasOwn(b,k)){
          const v=bodyText(b[k]);if(k==='title'&&!v)fail(400,'歌名不能为空');edits[k]=v;
        }
        if(Object.hasOwn(b,'cover')){
          if(!b.cover)delete edits.cover;
          else{const cover=safeCover(b.cover,id);if(!cover)fail(400,'封面来源无效');edits.cover=cover;}
        }
        db.prepare('UPDATE music_library SET edits=? WHERE id=?').run(JSON.stringify(edits),id);matchIndex=null;
        return send(200,{ok:true,song:find(id)});
      }
      const m=/^\/api\/library\/(audio|cover)\/([0-9a-f]{64})$/.exec(p);
      if(!m||!['GET','HEAD'].includes(method))fail(404,'未找到资源');
      const row=lookup.get(m[2]);if(!row)fail(404,'本地歌曲不存在');
      const file=localFile(row.file),meta=JSON.parse(row.metadata),demux=formats[path.extname(file).toLowerCase()];
      const st=fs.statSync(file);
      if(!st.isFile()||hash(`${st.size}:${st.mtimeMs}:${meta.side}`)!==row.stamp)fail(409,'本地文件已变化，请重新扫描');
      if(m[1]==='cover'){
        if(meta.cover!=='/api/library/cover/'+row.id)fail(404,'未找到内嵌封面');
        const img=meta.side?localFile(meta.side):await convert(file,row,true);
        await stream(req,res,img,/\.png$/i.test(img)?'image/png':'image/jpeg');
      }else{
        const direct=mediaTypes[demux]&&(demux!=='mov'||meta.codec==='aac')&&(demux!=='wav'||!meta.codec||meta.codec==='pcm_s16le');
        await stream(req,res,direct?file:await convert(file,row,false),direct?mediaTypes[demux]:'audio/mpeg');
      }
      return true;
    }catch(e){
      if(res.headersSent||res.destroyed){res.destroy();return true;}
      if(e.status)return send(e.status,{error:e.message});
      if(e instanceof SyntaxError||e instanceof TypeError)return send(400,{error:'请求参数有误'});
      if(e.code==='ENOENT'&&!e.cmd)return send(404,{error:'文件或音乐挂载目录不存在'});
      return send(503,{error:'本地音乐读取失败，请检查挂载权限和 FFmpeg'});
    }
  }
  return {handle,find,list,available,importArchive,findArchive,findMatch};
};
