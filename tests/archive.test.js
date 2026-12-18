'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {once}=require('node:events');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {setTimeout:delay}=require('node:timers/promises');
const {DatabaseSync}=require('node:sqlite');
const exec=promisify(execFile);
const archive=require('../src/archive');
const createLibrary=require('../src/library');
const transfer=archive.transfer;

function wavValue(value=0){const b=Buffer.alloc(16044);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(16000,40);b[44]=value;return b;}
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return `http://127.0.0.1:${server.address().port}`;}
async function until(fn,label){for(let i=0;i<500;i++){const v=await fn();if(v)return v;await delay(15);}assert.fail(label||'condition not reached');}
function track(id,extra={}){return {source:'netease',id:String(id),title:'海风',artist:'林屿',album:'潮汐',duration:1,...extra};}
async function makeSetup(t,{hosts='music.example.test',neteaseLevel='exhigh',makeWav=true}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'jukebox-archive-test-')),root=path.join(base,'archive'),music=path.join(base,'music'),data=path.join(base,'data'),dbPath=path.join(base,'test.sqlite');
  fs.mkdirSync(root);fs.mkdirSync(music);fs.mkdirSync(data);
  let wavFile='';
  if(makeWav){wavFile=path.join(base,'source.wav');await exec('ffmpeg',['-v','error','-y','-f','lavfi','-i','sine=frequency=440:duration=1','-ar','8000','-ac','1','-c:a','pcm_s16le',wavFile]);}
  const db=new DatabaseSync(dbPath);
  const json=(res,code,obj)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(obj));};
  const readBody=async req=>{let s='';for await(const c of req)s+=c;return JSON.parse(s||'{}');};
  const library=createLibrary({db,json,readBody,root:music,dataDir:data,archiveRoot:root,search:async()=>[]});
  let calls=0,lastResolve=null;
  const fetchAuthorized=async(url,allowed,signal)=>{calls++;lastResolve={url,allowed,signal};if(signal?.aborted)throw Error('aborted');const b=makeWav?fs.readFileSync(wavFile):wavValue();return new Response(b,{status:200,headers:{'content-type':'audio/wav','content-length':String(b.length)}});};
  const api=archive({db,root,hosts,library,fetchAuthorized,neteaseLevel});
  const saved=await act(api,{action:'settings',settings:{reserveGB:0,speedMB:100,retries:0,concurrency:1}});assert.deepEqual(saved,{ok:true});
  let closed=false;
  t.after(async()=>{try{if(!closed){await api.close();db.close();}}finally{try{fs.rmSync(base,{recursive:true,force:true,maxRetries:8,retryDelay:100});}catch(e){if(e.code!=='EPERM'&&e.code!=='EBUSY')throw e;}}});
  return {base,root,music,data,dbPath,db,library,api,fetchAuthorized,wavFile,get calls(){return calls;},get lastResolve(){return lastResolve;},close:async()=>{closed=true;await api.close();db.close();}};
}
async function act(api,body){return api.adminAction(body);}
async function approve(api,song,url=`https://music.example.test/${song.id}.wav`){const r=await act(api,{action:'approve',confirmed:true,song,url});assert.deepEqual(r,{ok:true});}
async function waitDone(api,song){return until(()=>{const j=api.snapshot().jobs.find(x=>x.song.source===song.source&&x.song.id===song.id&&x.status==='done');return j;},'archive job done');}
async function waitLinked(api,song){return until(()=>{const l=api.linkFor(song);return l&&api.snapshot().jobs.find(x=>x.song.source===song.source&&x.song.id===song.id&&x.status==='done');},'archive linked');}

test('settings persist in sqlite, validate 1–1000 and reject unsafe folders',async t=>{
  const s=await makeSetup(t,{makeWav:false});
  assert.deepEqual(s.api.snapshot().settings,{quotaGB:1000,reserveGB:0,folder:'',concurrency:1,retries:0,speedMB:100,auto:false,onPlaylist:true,seconds:60,plays:3,preferLocal:true});
  const saved=await act(s.api,{action:'settings',settings:{quotaGB:1,reserveGB:0,concurrency:1,retries:0,speedMB:1,seconds:0,plays:0,auto:true,onPlaylist:false,preferLocal:false,folder:'归档/办公室'}});
  assert.deepEqual(saved,{ok:true});
  assert.equal(s.api.snapshot().settings.quotaGB,1);
  assert.equal(s.api.snapshot().settings.folder,'归档/办公室');
  await s.api.close();
  const db=new DatabaseSync(s.dbPath);
  const library=createLibrary({db,json:(res,code,obj)=>{res.writeHead(code);res.end(JSON.stringify(obj));},readBody:async()=>({}),root:s.music,dataDir:s.data,archiveRoot:s.root,search:async()=>[]});
  const reopened=archive({db,root:s.root,hosts:'music.example.test',library,fetchAuthorized:s.fetchAuthorized});
  const before=reopened.snapshot().settings;
  assert.equal(before.quotaGB,1);assert.equal(before.auto,true);assert.equal(before.onPlaylist,false);assert.equal(before.preferLocal,false);assert.equal(before.folder,'归档/办公室');
  for(const patch of [{quotaGB:0},{quotaGB:1001},{quotaGB:1.5},{quotaGB:'x'},{reserveGB:-1},{reserveGB:1001},{concurrency:0},{concurrency:4},{retries:-1},{retries:6},{speedMB:0},{speedMB:101},{seconds:-1},{seconds:3601},{plays:-1},{plays:1001},{auto:'true'},{preferLocal:1},{folder:'../escape'},{folder:'a/../b'},{folder:'a\\b'},{folder:'a//b'},{folder:'CON'},{folder:'a/.'},{folder:'a/ '},{folder:'a<b'}]){
    const r=await act(reopened,{action:'settings',settings:patch});assert.equal(r.ok,false,JSON.stringify(patch));assert.equal(r.status,400);
  }
  assert.equal(reopened.snapshot().settings.quotaGB,1);
  assert.deepEqual(reopened.snapshot().settings,before);
  const edge=await act(reopened,{action:'settings',settings:{quotaGB:1000,reserveGB:1000,concurrency:3,retries:5,speedMB:100,seconds:3600,plays:1000}});assert.deepEqual(edge,{ok:true});
  assert.equal(reopened.snapshot().settings.quotaGB,1000);assert.equal(reopened.snapshot().settings.plays,1000);
  await reopened.close();db.close();
});

test('allowlist, private hosts, credentials and signed URLs are rejected before fetching',async t=>{
  const s=await makeSetup(t,{makeWav:false});
  for(const raw of ['http://music.example.test/a.wav','https://evil.example/a.wav','https://music.example.test:444/a.wav','https://u:p@music.example.test/a.wav','https://music.example.test/a.wav#frag','https://music.example.test/a.wav?token=1','https://music.example.test/a.wav?sign=abc','https://music.example.test/a.wav?cookie=x','https://music.example.test/a//b.wav']){
    const r=await act(s.api,{action:'source',confirmed:true,song:track('bad'),url:raw});assert.equal(r.ok,false,raw);assert.equal(r.status,400,raw);
  }
  const ok=await act(s.api,{action:'source',confirmed:true,song:track('ok'),url:'https://music.example.test/song.wav'});assert.deepEqual(ok,{ok:true});
  assert.equal(s.api.authorized(track('ok')),true);assert.equal(s.api.authorized(track('unknown')),false);
  assert.equal((await act(s.api,{action:'source',confirmed:true,song:track('qq',{source:'qq'}),url:'https://music.example.test/song.wav'})).ok,true);
  assert.equal(s.calls,0);
  const denied=await act(s.api,{action:'approve',confirmed:true,song:track('qq',{source:'qq'})});assert.equal(denied.ok,false);assert.equal(denied.status,400);assert.equal(s.calls,0);
  const confirmed=await act(s.api,{action:'source',song:track('noconsent'),url:'https://music.example.test/song.wav'});assert.equal(confirmed.ok,false);assert.equal(confirmed.status,400);
  assert.equal(s.api.authorized(track('noconsent')),false);
});

test('netease private download endpoint needs cookie, rejects trials, then archives and links',async t=>{
  let seen=[];
  let payload={code:200,data:{url:'https://music.example.test/download.wav',type:'mp3'}};
  const upstream=http.createServer((req,res)=>{seen.push({url:req.url,headers:req.headers});res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(payload));});
  const old=process.env.NETEASE_URL;process.env.NETEASE_URL=await listen(upstream);
  t.after(()=>{upstream.close();if(old===undefined)delete process.env.NETEASE_URL;else process.env.NETEASE_URL=old;});
  const s=await makeSetup(t,{hosts:'music.example.test',neteaseLevel:'hires'});
  s.api.setCookie(async()=> 'MUSIC_U=test-cookie');
  for(const bad of [{code:200,data:{url:'https://music.example.test/download.wav',freeTrialInfo:{start:0,end:30}}},{code:200,data:{url:'https://music.example.test/download.wav',freeTrialPrivilege:{resid:1}}},{code:200,data:{url:'https://music.example.test/download.wav',urlSource:'free'}},{code:200,data:{url:'https://music.example.test/download.wav',canDownload:false}},{code:200,data:{url:'https://music.example.test/download.wav',type:'试听'}},{code:404,data:{url:'https://music.example.test/download.wav'}}]){
    payload=bad;const r=await act(s.api,{action:'approve',confirmed:true,song:track('bad')});assert.equal(r.ok,true);
    await until(()=>s.api.snapshot().jobs.find(j=>j.song.id==='bad'&&j.status==='failed'),'trial rejected');assert.equal(s.calls,0);
  }
  payload={code:200,data:{url:'https://music.example.test/download.wav',type:'mp3',canDownload:true}};
  const song=track('good',{title:'完整曲',artist:'歌手',album:'专辑'});
  await approve(s.api,song,'');
  const job=await waitLinked(s.api,song);
  assert.equal(job.status,'done');assert.ok(s.calls>=1);assert.equal(s.lastResolve.allowed.includes('music.example.test'),true);
  const link=s.api.linkFor(song);assert.ok(link);assert.equal(link.source,'local');assert.equal(link.archived,true);assert.equal(link.title,'完整曲');
  assert.equal(s.api.snapshot().requests.find(r=>r.song.id==='good').status,'approved');
  assert.equal(s.api.snapshot().links.length,1);
  assert.ok(seen.some(x=>x.url.includes('/song/download/url/v1')&&x.url.includes('id=good')&&x.url.includes('level=hires')&&x.url.includes('cookie='+encodeURIComponent('MUSIC_U=test-cookie'))));
  assert.equal(s.api.authorized(song),true);
});

test('authorized download imports FFmpeg WAV, is idempotent and playback falls back to original when local is unavailable',async t=>{
  const s=await makeSetup(t,{hosts:'music.example.test'});
  const song=track('a',{title:'风',artist:'林屿',album:'潮汐'});
  const pre=await act(s.api,{action:'request',song});assert.deepEqual(pre,{ok:true});
  assert.equal(s.api.snapshot().requests[0].status,'pending');assert.equal(s.api.authorized(song),false);
  await approve(s.api,song);
  const job=await waitLinked(s.api,song);
  assert.equal(job.status,'done');assert.equal(s.calls,1);
  const local=s.api.linkFor(song);assert.ok(local);assert.equal(local.archived,true);assert.equal(local.source,'local');
  assert.equal(local.title,'风');assert.equal(local.artist,'林屿');assert.equal(local.album,'潮汐');
  assert.equal(s.api.snapshot().jobs.length,1);
  assert.equal(s.api.request(song,'user'),'linked');
  assert.equal(s.api.snapshot().jobs.length,1);assert.equal(s.calls,1);
  assert.equal(s.api.settings({preferLocal:true}).settings.preferLocal,true);
  const queue=[{uid:'u1',...song}];
  s.api.setScheduler(()=>queue[0],x=>({...x,source:'netease',id:song.id}));
  const play=await s.api.started('u1',{position:0.2,duration:1,previous:0});assert.ok(play);assert.equal(play.plays,0);assert.equal(play.elapsed>=0&&play.elapsed<=0.2,true);
  const played=await s.api.started('u1',{position:1,duration:1,previous:0.2});assert.equal(played.elapsed>=0.8&&played.elapsed<=1,true);assert.equal(played.plays,1);
  assert.equal((await s.api.started('u1',{position:1,duration:1,previous:1})).elapsed,played.elapsed);
  await s.api.close();
  const db=new DatabaseSync(s.dbPath);
  const library=createLibrary({db,json:(res,code,obj)=>{res.writeHead(code);res.end(JSON.stringify(obj));},readBody:async()=>({}),root:s.music,dataDir:s.data,archiveRoot:s.root,search:async()=>[]});
  const reopened=archive({db,root:s.root,hosts:'music.example.test',library,fetchAuthorized:s.fetchAuthorized});
  t.after(async()=>{await reopened.close();db.close();});
  reopened.setScheduler(()=>queue[0],x=>({...x,source:'netease',id:song.id}));
  const now=await reopened.started('u1',{position:1,duration:1,previous:1});assert.equal(now.elapsed,played.elapsed);assert.equal(now.plays,played.plays);
  const linked=reopened.linkFor(song);assert.ok(linked);assert.equal(linked.id,local.id);assert.equal(library.available(linked.id),true);
  fs.renameSync(path.join(s.root,job.path),path.join(s.root,job.path+'.missing'));
  assert.equal(library.available(linked.id),false);
  assert.equal(reopened.linkFor(song)?.id,linked.id);
  reopened.setExisting();
  assert.equal(reopened.snapshot().jobs.length,1);
  assert.equal(reopened.request(song),'pending');
  assert.equal(reopened.snapshot().requests[0].status,'pending');
  await approve(reopened,song);
  await waitLinked(reopened,song);
  assert.ok(library.available(reopened.linkFor(song).id));
});

test('pre-authorization policy auto-enqueues only when enabled and source is authorized; manual approval stays explicit',async t=>{
  const s=await makeSetup(t,{hosts:'music.example.test'});
  const auto=track('auto1',{title:'自动',artist:'甲',album:'乙'});
  assert.equal(s.api.request(auto,'auto',{targetSeconds:60,elapsed:60,targetPlays:3,plays:3}),'pending');
  assert.equal(s.api.snapshot().requests[0].status,'pending');assert.equal(s.api.snapshot().jobs.length,0);
  assert.equal((await act(s.api,{action:'source',confirmed:true,song:auto,url:'https://music.example.test/a.wav'})).ok,true);
  assert.equal(s.api.request(auto,'user'),'pending');
  await act(s.api,{action:'settings',settings:{auto:true,seconds:60,plays:3}});
  assert.equal(s.api.request(auto,'auto',{targetSeconds:60,elapsed:60,targetPlays:3,plays:3}),'pending');
  const playlist=track('pl1',{title:'歌单',artist:'甲',album:'乙'});
  await act(s.api,{action:'source',confirmed:true,song:playlist,url:'https://music.example.test/pl.wav'});
  s.api.playlist(null,playlist);
  const queued=await waitLinked(s.api,playlist);
  assert.equal(queued.status,'done');assert.ok(s.api.linkFor(playlist));
  const manual=track('manual',{title:'手动',artist:'甲',album:'乙'});
  await act(s.api,{action:'source',confirmed:true,song:manual,url:'https://music.example.test/m.wav'});
  assert.equal(s.api.request(manual,'admin',{manual:true}),'queued');
  await waitLinked(s.api,manual);
  assert.equal(s.api.snapshot().requests.find(r=>r.song.id==='auto1').status,'pending');
  const rejected=track('reject',{title:'拒绝',artist:'甲',album:'乙'});
  await act(s.api,{action:'source',confirmed:true,song:rejected,url:'https://music.example.test/r.wav'});
  assert.equal(s.api.request(rejected,'user'),'pending');
  await act(s.api,{action:'reject',song:rejected,reason:'不允许'});
  assert.equal(s.api.snapshot().requests.find(r=>r.song.id==='reject').status,'rejected');
  assert.equal(s.api.request(rejected,'admin',{manual:true}),'rejected');
});

test('exact host override persists, disables and resets without granting stale queued sources',async t=>{
  const s=await makeSetup(t,{makeWav:false,hosts:'music.example.test,127.0.0.1,*.test'}),{api}=s;
  assert.equal(api.snapshot().hostsOverride,false);assert.deepEqual(api.snapshot().allowedHosts,['music.example.test']);
  for(const hosts of ['*.example.test','127.0.0.1','127.1','[::1]','a.test:443','u@a.test','https://a.test','a..test','-x.test','x-.test','a.test,',[],false]){
    assert.equal((await act(api,{action:'settings',settings:{hosts}})).status,400);
  }
  for(const url of ['https://music.example.test:443/x','https://@music.example.test/x','https://sub.music.example.test/x']){
    assert.equal((await act(api,{action:'source',song:track(1),confirmed:true,url})).status,400);
  }
  await approve(api,track(1));api.settings({hosts:' A.test, b.test,a.test'});
  assert.equal(api.authorized(track(1)),false);
  await until(()=>api.snapshot().jobs[0].status==='failed');assert.equal(s.calls,0);
  await api.close();const reopened=archive({db:s.db,root:s.root,hosts:'new.test',library:s.library});
  assert.equal(reopened.snapshot().hostsOverride,true);assert.deepEqual(reopened.snapshot().allowedHosts,['a.test','b.test']);
  reopened.settings({hosts:''});assert.deepEqual(reopened.snapshot().allowedHosts,[]);assert.equal(reopened.snapshot().hostsOverride,true);
  reopened.settings({hosts:null});assert.deepEqual(reopened.snapshot().allowedHosts,['new.test']);assert.equal(reopened.snapshot().hostsOverride,false);
});

test('host check rejects mixed DNS, pins public IP and closes TLS without HTTP',async t=>{
  const {api}=await makeSetup(t,{makeWav:false});const host='music.example.test';
  let list=[{address:'8.8.8.8'},{address:'127.0.0.1'}],opts,closed=false;
  const lookup=t.mock.method(require('node:dns').promises,'lookup',async()=>list);
  t.mock.method(require('node:tls'),'connect',options=>{
    opts=options;const socket=new (require('node:events').EventEmitter)();socket.authorized=true;
    socket.destroy=()=>{closed=true;};queueMicrotask(()=>socket.emit('secureConnect'));return socket;
  });
  const check=host=>act(api,{action:'checkHost',host});
  assert.equal((await check('other.test')).status,400);assert.equal(lookup.mock.callCount(),0);
  assert.equal((await check(host)).status,403);assert.equal(opts,undefined);
  list=list.slice(0,1);assert.equal((await check(host)).ok,true);assert.equal(closed,true);
  assert.deepEqual(opts,{host:'8.8.8.8',port:443,servername:host,rejectUnauthorized:true});
  t.mock.timers.enable({apis:['setTimeout']});list=new Promise(()=>{});
  const pending=check(host);t.mock.timers.tick(8001);assert.equal((await pending).status,504);
});

test('storage check only probes configured safe directory and cleans up on error',async t=>{
  const {api,root,music}=await makeSetup(t,{makeWav:false});api.settings({folder:'子目录'});
  const check=()=>act(api,{action:'checkStorage',folder:'../music'});
  assert.equal((await check()).ok,true);const dir=path.join(root,'子目录');assert.deepEqual(fs.readdirSync(dir),[]);
  fs.writeFileSync(path.join(dir,'untouched'),'data');
  const sync=t.mock.method(fs,'fsyncSync',()=>{throw Error('disk full');});
  assert.equal((await check()).status,503);sync.mock.restore();assert.deepEqual(fs.readdirSync(dir),['untouched']);
  fs.symlinkSync(music,path.join(root,'link'),process.platform==='win32'?'junction':'dir');api.settings({folder:'link'});
  assert.equal((await check()).ok,false);assert.deepEqual(fs.readdirSync(music),[]);
});

test('public IPv6 addresses are accepted while private ranges are rejected',()=>{
  assert.equal(archive.publicAddress('8.8.8.8'),true);
  assert.equal(archive.publicAddress('2001:4860:4860::8888'),true);
  assert.equal(archive.publicAddress('2a00:1450:4001::1'),true);
  assert.equal(archive.publicAddress('2606:4700::1'),true);
  assert.equal(archive.publicAddress('10.0.0.1'),false);
  assert.equal(archive.publicAddress('192.168.1.2'),false);
  assert.equal(archive.publicAddress('::1'),false);
  assert.equal(archive.publicAddress('fe80::1'),false);
  assert.equal(archive.publicAddress('2001:db8::1'),false);
});

test('popular ranking keeps song metadata for the admin page',async t=>{
  const s=await makeSetup(t,{makeWav:false});
  s.db.prepare('INSERT INTO archive_stats(song,plays,meta) VALUES(?,?,?)').run('netease:abc',3,JSON.stringify({source:'netease',id:'abc',title:'晴天',artist:'周杰伦',album:'叶惠美',duration:269}));
  const top=s.api.snapshot().popular[0];
  assert.equal(top.plays,3);
  assert.equal(top.song.title,'晴天');
  assert.equal(top.song.artist,'周杰伦');
  assert.equal(top.song.duration,269);
});

test('normal length tracks count once after one second and only request at threshold',async t=>{
  const {api}=await makeSetup(t,{makeWav:false});
  const head={...track('long',{duration:240}),uid:'first'};
  api.setScheduler(()=>head,archive.song);
  api.settings({auto:true,onPlaylist:true,seconds:60,plays:0});
  assert.equal((await api.started(head.uid,{position:0.2})).plays,0);
  assert.equal((await api.started(head.uid,{position:4})).plays,1);
  assert.equal((await api.started(head.uid,{position:30})).plays,1);
  assert.equal(api.snapshot().requests.length,0);
  await api.started(head.uid,{position:60});
  assert.equal(api.snapshot().requests[0].status,'pending');
  head.uid='second';
  assert.equal((await api.started(head.uid,{position:4})).plays,2);
});
