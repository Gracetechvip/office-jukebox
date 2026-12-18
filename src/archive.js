'use strict';
/* Authorized archival. Browser requests carry only a song. Signed URLs and
 * credentials remain in server state. A public hostname allowlist is not an
 * entitlement: an owner confirms a permanent-save grant for each track.
 * Streaming/cache URLs are never converted to permanent files. */
const https=require('node:https');
const tls=require('node:tls');
const dns=require('node:dns').promises;
const net=require('node:net');
const fs=require('node:fs');
const path=require('node:path');
const {Readable}=require('node:stream');
const G=1e9;
const DEFAULTS={quotaGB:1000,reserveGB:20,folder:'',concurrency:2,retries:3,speedMB:5,auto:false,onPlaylist:true,seconds:60,plays:3,preferLocal:true};
const fail=(status,error)=>{throw Object.assign(Error(error),{status,publicMessage:error});};
const key=s=>`${s.source}:${s.id}`;
const clean=v=>String(v??'').trim().slice(0,200);
const integer=(v,min,max)=>{const n=Number(v);if(v===''||v==null||!Number.isInteger(n)||n<min||n>max)fail(400,'参数超出允许范围');return n;};
function song(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||!['netease','qq'].includes(value.source)||!/^[\w.-]{1,128}$/.test(String(value.id??'')))fail(400,'仅支持有效的在线歌曲');
  const t={source:value.source,id:String(value.id),title:clean(value.title)||'未知曲目',artist:clean(value.artist),album:clean(value.album),duration:Math.min(86400,Math.max(0,Number(value.duration)||0)),cover:''};
  if(typeof value.cover==='string'&&value.cover.length<1500){try{const u=new URL(value.cover);if(/^https?:$/.test(u.protocol)&&!u.username&&!u.password&&!u.port&&/(^|\.)(music\.126\.net|gtimg\.cn|gtimg\.com)$/i.test(u.hostname))t.cover=u.href;}catch{}}
  return t;
}
function folderOk(v){
  if(typeof v!=='string'||v.length>360||v.includes('\\')||/[\x00-\x1f\x7f<>:"|?*]/.test(v))fail(400,'归档子目录无效');
  if(!v)return '';
  if(v.split('/').some(s=>!s||s==='.'||s==='..'||s.endsWith('.')||s.endsWith(' ')||/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(s)||Array.from(s).length>44))fail(400,'归档子目录无效');
  return v;
}
const blocked=new net.BlockList();
for(const [subnet,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(subnet,bits,'ipv4');
for(const [subnet,bits] of [['::',128],['::1',128],['fc00::',7],['fe80::',10],['ff00::',8],['2001:db8::',32]])blocked.addSubnet(subnet,bits,'ipv6');
function publicAddress(address){
  const family=net.isIP(address);if(!family)return false;
  if(family===6&&(!/^[23][a-f0-9]{3}:/i.test(address)||address.includes('%')||/^(2002:|2001:0*:|3fff:)/i.test(address)))return false;
  return !blocked.check(address,family===6?'ipv6':'ipv4');
}
function domain(host){
  return typeof host==='string'&&host.length<=253&&/\.[a-z][a-z0-9-]*$/i.test(host)&&
    host.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))&&
    !net.isIP(host)&&require('node:url').domainToASCII(host)===host.toLowerCase();
}
function hostList(value,strict=false){
  if(typeof value!=='string')fail(400,'请使用逗号分隔域名');
  if(!value.trim())return [];
  const names=value.split(',').map(x=>x.trim().toLowerCase());
  if(strict&&!names.every(domain))fail(400,'请只填写完整域名，不含协议、通配符、IP、端口或凭证');
  return [...new Set(names.filter(domain))];
}
function authorizedUrl(raw,allowed){
  let u;
  try{u=new URL(raw);}catch{fail(400,'授权链接无效');}
  // URL silently strips explicit :443, empty userinfo and certain escapes.
  if(typeof raw!=='string'||!domain(u.hostname)||/^https:\/\/([^/?#]+)/i.exec(raw)?.[1].toLowerCase()!==u.hostname)fail(400,'授权链接域名无效');
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||!allowed.includes(u.hostname)||raw.length>2048||/\.\./i.test(u.pathname))fail(400,'链接不在允许长期保存的 HTTPS 来源中');
  if(/(^|\/)(\.\.?)(\/|$)|\/\/|\\|%2f|%5c|%2e|[\x00-\x1f\x7f]/.test(u.pathname)||/[?&](?:cookie|authorization|token|sign|signature|expires|auth_key|key|secret|sig|policy|credential|access_key|accesskey|nonce|session)=/i.test(u.search))fail(400,'链接格式不符合直连音频授权要求');
  return u;
}
function transfer(url,allowed,signal,connect=connectHttps){
  return new Promise((resolve,reject)=>{
    let done=false,req;
    const end=(error,value)=>{if(done)return;done=true;clearTimeout(timeout);signal.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    const abort=()=>{const e=Error('授权下载已取消');req?.destroy();end(e);};
    signal.addEventListener('abort',abort,{once:true});if(signal.aborted)return abort();
    const timeout=setTimeout(()=>{const e=Error('授权下载超时');req?.destroy();end(e);},25000);
    try{
      const u=authorizedUrl(url,allowed);
      req=connect(u,{signal,timeout:15000,servername:u.hostname,headers:{Accept:'audio/*, application/octet-stream;q=0.8','Accept-Encoding':'identity','User-Agent':'Jukebox-Archive/1.0'}},r=>{
        if(r.statusCode!==200){r.resume();return end(Error('授权来源不可用'));}
        if(r.headers['content-range']||!/^(audio\/|application\/octet-stream)/i.test(r.headers['content-type']||'')||/(no-store|no-cache|private)/i.test(r.headers['cache-control']||'')||r.headers['content-encoding']&&r.headers['content-encoding']!=='identity'){r.destroy();return end(Error('授权来源未提供完整可保存音频'));}
        clearTimeout(timeout);
        const headers=new Headers();for(const k of ['content-type','content-length','cache-control'])if(r.headers[k])headers.set(k,r.headers[k]);
        end(null,new Response(Readable.toWeb(r),{status:200,headers}));
      });
      req.once('error',e=>end(e));req.once('close',()=>{if(!done)end(Error('授权下载连接已关闭'));});
      req.end();
    }catch(e){end(e);}
  });
}
async function publicLookup(host){
  const list=await dns.lookup(host,{all:true,verbatim:true});
  if(!list.length||list.some(x=>!publicAddress(x.address)))fail(403,'来源地址不在公网范围');
  return list;
}
function connectHttps(u,opts,callback){
  return https.request(u,{...opts,agent:false,rejectUnauthorized:true,lookup:(host,options,cb)=>{
    publicLookup(host).then(list=>options?.all?cb(null,list):cb(null,list[0].address,list[0].family),cb);
  }},callback);
}
async function checkHost(value,isAllowed){
  const host=typeof value==='string'?value.trim().toLowerCase():'';
  if(!domain(host)||!isAllowed(host))fail(400,'请选择已保存的白名单域名');
  let socket,timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error(),{status:504,publicMessage:'DNS 或 TLS 检测超时'})),8000);});
  try{
    const [target]=await Promise.race([publicLookup(host),timeout]);
    if(!isAllowed(host))fail(403,'域名已不在白名单中');
    // Pin a validated address; SNI and certificate validation use the original name.
    socket=tls.connect({host:target.address,port:443,servername:host,rejectUnauthorized:true});
    await Promise.race([timeout,new Promise((resolve,reject)=>{
      socket.once('secureConnect',()=>socket.authorized?resolve():reject(Error()));
      socket.once('error',reject);socket.once('close',()=>reject(Error()));
    })]);
    return {ok:true,message:`${host} 公网解析和 TLS 证书验证通过`};
  }catch(e){if(e.publicMessage)throw e;fail(502,socket?'TLS 连接或证书验证失败':'域名解析失败');}
  finally{clearTimeout(timer);socket?.destroy();}
}
module.exports=function archive({db,root,hosts='',library,neteaseLevel='exhigh',neteaseRequest,fetchAuthorized=transfer,onSettings=()=>{}}){
  root=path.resolve(root);
  const envHosts=hostList(String(hosts));
  db.exec(`CREATE TABLE IF NOT EXISTS archive_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1),config TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_stats(song TEXT PRIMARY KEY,plays INTEGER NOT NULL DEFAULT 0,meta TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS archive_requests(src TEXT NOT NULL,track TEXT NOT NULL,song TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','rejected','approved')),reason TEXT NOT NULL DEFAULT '',at INTEGER NOT NULL,PRIMARY KEY(src,track));
    CREATE TABLE IF NOT EXISTS archive_sources(src TEXT NOT NULL,track TEXT NOT NULL,song TEXT NOT NULL,url TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'url',at INTEGER NOT NULL,PRIMARY KEY(src,track));
    CREATE TABLE IF NOT EXISTS archive_links(src TEXT NOT NULL,track TEXT NOT NULL,song TEXT NOT NULL,local_id TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(src,track));
    CREATE TABLE IF NOT EXISTS archive_plays(song TEXT NOT NULL,uid TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(song,uid));
    CREATE TABLE IF NOT EXISTS archive_playlist(uid TEXT PRIMARY KEY,song TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_heard(song TEXT NOT NULL,uid TEXT NOT NULL,ranges TEXT NOT NULL DEFAULT '[]',PRIMARY KEY(song,uid));
    CREATE TABLE IF NOT EXISTS archive_counted(song TEXT NOT NULL,uid TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(song,uid));
    CREATE TABLE IF NOT EXISTS archive_listen(song TEXT NOT NULL,uid TEXT NOT NULL,elapsed REAL NOT NULL DEFAULT 0,plays INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL,high REAL NOT NULL DEFAULT 0,PRIMARY KEY(song,uid));`);
  if(!db.prepare('PRAGMA table_info(archive_listen)').all().some(c=>c.name==='high'))db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE archive_listen ADD COLUMN high REAL NOT NULL DEFAULT 0;
    UPDATE archive_listen SET high=elapsed;
    COMMIT;`);
  if(!db.prepare('PRAGMA table_info(archive_stats)').all().some(c=>c.name==='meta'))db.exec("ALTER TABLE archive_stats ADD COLUMN meta TEXT NOT NULL DEFAULT ''");
  const getListen=db.prepare('SELECT elapsed,high FROM archive_listen WHERE song=? AND uid=?'),getCounted=db.prepare('SELECT at FROM archive_counted WHERE song=? AND uid=?');
  const selectSettings=db.prepare('SELECT config FROM archive_settings WHERE singleton=1'),writeSettings=db.prepare('INSERT INTO archive_settings VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET config=excluded.config');
  let config={...DEFAULTS};try{if(selectSettings.get())config={...config,...JSON.parse(selectSettings.get().config)};}catch{}
  const effectiveHosts=()=>config.hosts==null?envHosts:hostList(config.hosts);
  let allowed=effectiveHosts();
  const reqRow=db.prepare('SELECT * FROM archive_requests WHERE src=? AND track=?'),sourceRow=db.prepare('SELECT * FROM archive_sources WHERE src=? AND track=?'),linkRow=db.prepare('SELECT * FROM archive_links WHERE src=? AND track=?');
  const getStats=db.prepare('SELECT plays FROM archive_stats WHERE song=?'),getReq=db.prepare('SELECT * FROM archive_requests'),getSrc=db.prepare('SELECT * FROM archive_sources'),getLinks=db.prepare('SELECT * FROM archive_links');
  let worker=null,stopping=null;
  function validate(patch){const next={...config};
    for(const [k,min,max] of [['quotaGB',1,1000],['reserveGB',0,1000],['concurrency',1,3],['retries',0,5],['speedMB',1,100],['seconds',0,3600],['plays',0,1000]])if(Object.hasOwn(patch,k))next[k]=integer(patch[k],min,max);
    if(Object.hasOwn(patch,'folder'))next.folder=folderOk(patch.folder);
    if(Object.hasOwn(patch,'hosts')){
      if(patch.hosts===null)delete next.hosts;
      else next.hosts=hostList(patch.hosts,true).join(',');
    }
    for(const k of ['auto','onPlaylist','preferLocal'])if(Object.hasOwn(patch,k)){if(typeof patch[k]!=='boolean')fail(400,'开关参数无效');next[k]=patch[k];}
    return next;
  }
  // Report storage before the first job (or before the worker exists) without
  // paying for a worker and its open handles. Refreshed at most every 15s.
  let usageAt=0,usageValue=null;
  function localUsage(){
    if(usageValue&&Date.now()-usageAt<15000)return usageValue;
    usageAt=Date.now();
    try{
      if(fs.realpathSync(root)!==root||!fs.statSync(root).isDirectory())throw Error('无效归档目录');
      fs.accessSync(root,fs.constants.R_OK|fs.constants.W_OK);
      const st=fs.statfsSync(root);let used=0;
      (function walk(dir){for(const ent of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,ent.name);if(ent.isDirectory())walk(file);else if(ent.isFile())used+=fs.lstatSync(file).size;}})(root);
      usageValue={usedBytes:used,freeBytes:st.bavail*st.bsize,available:true};
    }catch{usageValue={usedBytes:0,freeBytes:0,available:false};}
    return usageValue;
  }
  function usage(){return worker?worker.usage():localUsage();}
  function storageSettings(){return {quotaBytes:config.quotaGB*G,reserveBytes:config.reserveGB*G,folder:config.folder,concurrency:config.concurrency,retries:config.retries,speedMB:config.speedMB};}
  function authorized(song){const source=sourceRow.get(song.source,song.id);if(!source)return false;try{return authorizedUrl(source.kind==='netease-download'?'https://'+allowed[0]+'/download':source.url,allowed)&&(!source.kind||source.kind==='url'||source.kind==='netease-download');}catch{return false;}}
  async function resolve(song,signal,setHost){
    if(song.source==='local')return false;
    const source=sourceRow.get(song.source,song.id);if(!source)fail(403,'该歌曲没有可长期保存的授权来源');
    let url=source.url;
    if(source.kind==='netease-download'){
      if(song.source!=='netease'||!allowed.length)fail(403,'未配置网易云独立下载授权来源');
      const data=await (neteaseRequest||ne)('/song/download/url/v1?id='+encodeURIComponent(song.id)+'&level='+encodeURIComponent(neteaseLevel),{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
      const item=data?.data&&!Array.isArray(data.data)?data.data:(Array.isArray(data?.data)?data.data[0]:null);
      if(!item||data.code!==200||!item.url||item.freeTrialInfo||item.urlSource==='free'||item.canDownload===false||item.freeTrialPrivilege?.resid!==undefined||/试听|试看|free.?trial|trial.?audio/i.test(String(item.type||item.encodeType||'')))fail(403,'该授权接口未返回可永久保存的完整音频，未归档');
      url=item.url;
    }
    let u;try{u=authorizedUrl(url,allowed);}catch(e){throw Object.assign(Error(e.publicMessage||'授权来源未提供完整音频'),{publicMessage:e.publicMessage||'授权来源未提供完整音频'});}
    signal.throwIfAborted();setHost(u.hostname);
    try{return await fetchAuthorized(u.href,allowed,signal);}catch(e){
      // Deterministic authorization/format failures must not be retried.
      // Network, TLS, proxy and timeout errors stay retryable so `retries` works.
      if(e.status===400||e.status===403)throw Object.assign(Error(e.publicMessage||'授权来源未提供完整音频'),{publicMessage:e.publicMessage||'授权来源未提供完整音频',status:e.status});
      throw e;
    }
  }
  async function ne(p,opt){let url=(process.env.NETEASE_URL||'http://netease:3300').replace(/\/+$/, '')+p;
    const cookie=await neteaseCookie?.();if(cookie)url+=(url.includes('?')?'&':'?')+'cookie='+encodeURIComponent(cookie);
    const r=await fetch(url,opt);if(!r.ok)throw Error('授权来源不可用');return r.json();}
  let neteaseCookie=null;
  function getWorker(){
    if(!worker&&!stopping)worker=require('./archive-worker')({db,root,settings:storageSettings,resolve,onComplete:async(t,rel)=>{
      const local=await library.importArchive(rel,t);
      db.prepare('UPDATE archive_requests SET status=?,reason=? WHERE src=? AND track=?').run('approved','',t.source,t.id);
      if(!availableLink(t))linkSong(t,local.id);
    }});
    return worker;
  }
  const publicSong=r=>JSON.parse(r.song);
  function status(){return (worker?worker.jobs():[]).map(j=>({...j,error:j.error||''}));}
  function linkFor(song){const row=linkRow.get(song.source,song.id);return row&&library.find(row.local_id);}
  function availableLink(t){const local=linkFor(t);return local&&library.available(local.id);}
  function linkSong(song,localId){
    const local=library.find(String(localId??''));if(!local||!library.available(local.id))fail(400,'请选择有效的本地歌曲');
    db.prepare('INSERT INTO archive_links(src,track,song,local_id,at) VALUES(?,?,?,?,?) ON CONFLICT(src,track) DO UPDATE SET local_id=excluded.local_id,at=excluded.at').run(song.source,song.id,JSON.stringify(song),local.id,Date.now());return local;
  }
  function request(song,trigger='user',detail={}){
    if(song.source==='local')return 'linked';
    const canonical=songInput?.(song);song=canonical&&canonical.source!=='local'?{...canonical,source:song.source,id:String(song.id)}:song;
    if(availableLink(song))return 'linked';
    const file=worker?.lookup(song.source,song.id);
    const local=file&&library.findArchive(file);
    if(local){linkSong(song,local.id);return 'linked';}
    const job=worker?.jobs().find(x=>key(x.song)===key(song));
    if(job&&(['running','queued','paused'].includes(job.status)||trigger==='auto'))return job.status;
    const r=reqRow.get(song.source,song.id);
    if(r?.status==='rejected')return 'rejected';
    const fields=[];if(trigger==='auto'){if(detail.targetSeconds>0)fields.push(`本次实播 ${Math.floor(detail.elapsed||0)} / ${detail.targetSeconds} 秒`);if(detail.targetPlays>0)fields.push(`累计 ${detail.plays||0} / ${detail.targetPlays} 次`);}
    const reason=trigger==='user'?'manual':trigger==='admin'?(detail.manual?'manual':'history'):fields.join(' · ')||`加入自动歌单${trigger==='playlist'&&!config.onPlaylist?'（未开启该策略）':''}`;
    if(r?.status!=='pending')db.prepare("INSERT INTO archive_requests VALUES(?,?,?,'pending',?,?) ON CONFLICT(src,track) DO UPDATE SET song=excluded.song,status='pending',reason=excluded.reason,at=excluded.at").run(song.source,song.id,JSON.stringify(song),reason,Date.now());
    // A grant is permission, not a download. Manual policy request only
    // enters pending; a saved owner approval or a policy on an authorized
    // track is required before dispatch. A denied request stays denied.
    const automated=config.auto&&trigger!=='user'&&trigger!=='admin'&&((trigger==='playlist'&&config.onPlaylist&&!!detail.added)||(trigger==='auto'&&(detail.hitSeconds||detail.hitPlays||detail.added)));
    if(trigger==='admin'||automated){if(authorized(song)){db.prepare("UPDATE archive_requests SET status='approved' WHERE src=? AND track=?").run(song.source,song.id);getWorker().enqueue(song);return 'queued';}}
    return 'pending';
  }
  function snapshot(){return {settings:{...config},root,usage:usage(),
    requests:getReq.all().map(r=>({song:publicSong(r),status:r.status,reason:r.reason,at:r.at})),jobs:status(),
    popular:db.prepare('SELECT song,plays,meta FROM archive_stats ORDER BY plays DESC,song ASC LIMIT 200').all().map(r=>{let t=null;try{t=r.meta?JSON.parse(r.meta):null;}catch{}if(!t){const i=r.song.indexOf(':');t={source:r.song.slice(0,i),id:r.song.slice(i+1)};}return {song:t,plays:r.plays};}),
    links:getLinks.all().map(r=>({song:publicSong(r),local:library.find(r.local_id)})).filter(x=>x.local),allowedHosts:[...allowed],hostsOverride:config.hosts!=null,
    sources:getSrc.all().map(r=>({song:publicSong(r),host:r.kind==='netease-download'?'网易云独立下载接口':new URL(r.url).hostname}))};
  }
  function settings(patch){
    if(patch===undefined)return {settings:{...config}};
    const next=validate(patch);writeSettings.run(JSON.stringify(next));config=next;
    if(Object.hasOwn(patch,'hosts')){allowed=effectiveHosts();worker?.restrictHosts(allowed);}
    if(Object.hasOwn(patch,'folder'))worker?.refresh();
    onSettings(next);return {settings:{...config}};
  }
  function control(id,command){if(!worker)fail(404,'任务不存在');return worker.control(id,command);}
  function configure(body,kind=String(body.url||'').trim()?'url':'netease-download'){
    if(body.confirmed!==true)fail(400,'请明确确认拥有长期保存授权');
    const t=song(body.song);
    if(kind==='netease-download'&&(t.source!=='netease'||!allowed.length))fail(400,'当前未配置网易云独立下载授权来源');
    if(!['url','netease-download'].includes(kind))fail(400,'请提供授权下载文件地址');
    const u=kind==='url'?authorizedUrl(body.url,allowed):null;
    db.prepare('INSERT INTO archive_sources(src,track,song,url,kind,at) VALUES(?,?,?,?,?,?) ON CONFLICT(src,track) DO UPDATE SET url=excluded.url,kind=excluded.kind,song=excluded.song,at=excluded.at').run(t.source,t.id,JSON.stringify(t),u?.href||'',kind,Date.now());return t;
  }
  function approve(body){
    const url=String(body.url??'').trim();
    const kind=url?'url':body.song?.source==='netease'?'netease-download':'';
    if(!kind)fail(400,'QQ 音乐须提供已授权的 HTTPS 文件地址');
    const t=configure(body,kind);
    db.prepare("INSERT INTO archive_requests VALUES(?,?,?,'approved','manual',?) ON CONFLICT(src,track) DO UPDATE SET song=excluded.song,status='approved',reason='manual',at=excluded.at").run(t.source,t.id,JSON.stringify(t),Date.now());getWorker().enqueue(t);return 'queued';
  }
  async function handle(req,res,url,user,readBody,json){
    const p=url.pathname,method=req.method;
    if(p==='/api/archive/status'&&method==='GET'){
      const items=new Map();
      function put(t,status){items.set(key(t),{source:t.source,id:t.id,status});}
      for(const j of worker?.jobs()||[])put(j.song,j.status==='done'&&!worker.lookup(j.song.source,j.song.id)?'failed':j.status);
      for(const r of getReq.all())if(r.status!=='approved')put(publicSong(r),r.status);
      for(const l of getLinks.all()){
        const t=publicSong(l);
        if(library.available(l.local_id))put(t,'linked');
        else if(!items.has(key(t)))put(t,'failed');
      }
      json(res,200,{items:[...items.values()],canRequest:true});return true;
    }
    if(p==='/api/archive/request'&&method==='POST'){
      try{json(res,200,{ok:true,status:request(song(await readBody(req)))});}catch(e){json(res,e.status||400,{error:e.publicMessage||'申请失败'});}
      return true;
    }
    return false;
  }
  async function adminAction(body){
    try{
      switch(body.action){
        case 'settings':settings(body.settings||{});break;
        case 'checkHost':return await checkHost(body.host,host=>allowed.includes(host));
        case 'checkStorage':{
          try{require('./archive-worker').checkStorage(root,config.folder);}
          catch(e){if(e.publicMessage)throw e;fail(503,'归档目录读写或清理失败，请检查挂载和权限');}
          usageAt=0;worker?.refresh();return {ok:true,message:'归档目录临时文件写入、读取和清理通过'};
        }
        case 'request':request(song(body.song),'admin',{manual:true});break;
        case 'approve':approve(body);break;
        case 'source':configure(body);break;
        case 'reject':{const t=song(body.song),old=reqRow.get(t.source,t.id);if(old&&old.status==='pending')db.prepare('UPDATE archive_requests SET status=?,reason=? WHERE src=? AND track=?').run('rejected',clean(body.reason).slice(0,120)||'管理员未批准长期保存',t.source,t.id);break;}
        case 'link':linkSong(song(body.song),body.localId);break;
        case 'unlink':{const t=song(body.song);db.prepare('DELETE FROM archive_links WHERE src=? AND track=?').run(t.source,t.id);break;}
        case 'control':control(body.id,body.command);break;
        case 'forget':{const t=song(body.song);if(worker){const job=worker.jobs().find(j=>key(j.song)===key(t));if(job&&['queued','running','paused'].includes(job.status))control(job.id,'cancel');}
          db.prepare('DELETE FROM archive_sources WHERE src=? AND track=?').run(t.source,t.id);
          db.prepare("UPDATE archive_requests SET status='rejected',reason='授权已撤销' WHERE src=? AND track=? AND status='pending'").run(t.source,t.id);break;}
        default:fail(400,'未知归档操作');
      }
      return {ok:true};
    }catch(e){return {ok:false,status:e.status||400,error:e.publicMessage||'归档操作失败'};}
  }
  // Persist the furthest audible position per queue UID as a [0, high]
  // coverage interval. Repeated positions and reconnects do not add time;
  // client-reported positions are the source, not a wall-clock measurement.
  function heardSpans(song,uid){
    const row=db.prepare('SELECT ranges FROM archive_heard WHERE song=? AND uid=?').get(key(song),uid);
    return row?JSON.parse(row.ranges):[];
  }
  function merge(segments){
    const out=[];
    for(const [a,b] of segments.filter(([a,b])=>b>a).sort((x,y)=>x[0]-y[0])){
      if(!out.length||out.at(-1)[1]<a)out.push([a,b]);else out.at(-1)[1]=Math.max(b,out.at(-1)[1]);
    }
    return out;
  }
  function length(segments){return merge(segments).reduce((n,[a,b])=>n+b-a,0);}
  async function started(uid,report={}){
    if(!uid)return null;
    const head=schedulerHead?.();if(!head||head.uid!==uid||head.source==='local')return null;
    // Guard against a lookup that was aliased back to local by normalization;
    // the queue item's original source/id remain the catalog identity.
    const song=songInput?.(head)||head;if(!song||song.source==='local')return null;
    const duration=Math.max(0,Number(song.duration)||Number(report.duration)||0),at=Number(report.position);
    if(!(duration>0&&at>=0&&at<=duration))return null;
    const old=getListen.get(key(song),uid);
    const now=Math.min(duration,at),when=Date.now();
    // Anchor the first audible report at p and extend the high-watermark as
    // subsequent reports advance. Backward seeks never add time.
    const oldEnd=Math.max(old?.high||0,old?.elapsed||0);
    if(!old||now>oldEnd||!heardSpans(song,uid).length){
      db.prepare('INSERT OR REPLACE INTO archive_heard(song,uid,ranges) VALUES(?,?,?)').run(key(song),uid,JSON.stringify([[0,Math.max(oldEnd,now)]]));
    }
    const merged=heardSpans(song,uid),elapsed=length(merged);
    const counted=getCounted.get(key(song),uid);
    if(!counted&&elapsed>=Math.min(1,duration)){
      db.prepare('INSERT INTO archive_counted(song,uid,at) VALUES(?,?,?)').run(key(song),uid,when);
      db.prepare("INSERT INTO archive_stats(song,plays,meta) VALUES(?,1,?) ON CONFLICT(song) DO UPDATE SET plays=plays+1,meta=CASE WHEN excluded.meta<>'' THEN excluded.meta ELSE archive_stats.meta END").run(key(song),JSON.stringify(song));
    }
    const stat=getStats.get(key(song))?.plays||0;
    const high=merged.length?merged.at(-1)[1]:now;
    db.prepare('INSERT INTO archive_listen(song,uid,elapsed,plays,at,high) VALUES(?,?,?,?,?,?) ON CONFLICT(song,uid) DO UPDATE SET elapsed=excluded.elapsed,plays=excluded.plays,at=excluded.at,high=excluded.high').run(key(song),uid,elapsed,stat,when,high);
    if(config.auto&&((config.seconds>0&&elapsed>=config.seconds)||(config.plays>0&&stat>=config.plays))&&!availableLink(song)&&!worker?.lookup(song.source,song.id)){
      request(song,'auto',{targetSeconds:config.seconds,elapsed,hitSeconds:config.seconds>0&&elapsed>=config.seconds,targetPlays:config.plays,plays:stat,hitPlays:config.plays>0&&stat>=config.plays});
    }
    return {elapsed,plays:stat};
  }
  let schedulerHead=()=>null,songInput=null;
  // "Added to the auto playlist" is a deliberate event, not every playback
  // start. request() already deduplicates the same song, so no extra state is
  // needed here and a missing uid can no longer break the trigger.
  function playlist(uid,song){if(!song||song.source==='local')return;if(config.auto&&config.onPlaylist)request(song,'auto',{added:true});}
  function refresh(){return worker?.refresh();}
  async function close(){if(worker){stopping=worker.close();worker=null;await stopping;stopping=null;}}
  return {handle,adminAction,started,playlist,refresh,close,linkFor,snapshot,settings,usage,authorized,request,setCookie:get=>{neteaseCookie=get;},setExisting:()=>{worker=getWorker();},setScheduler:(get,normalize)=>{schedulerHead=get;songInput=normalize;}};
};
module.exports.song=song;
module.exports.transfer=transfer;
module.exports.publicAddress=publicAddress;
