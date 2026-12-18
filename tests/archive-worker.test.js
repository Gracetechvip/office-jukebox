'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const worker=require('../src/archive-worker');
function wav(value=0){
 const b=Buffer.alloc(16044);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(16000,40);b[44]=value;return b;
}
const song=(id,source='qq')=>({source,id,title:'歌曲',artist:'歌手',album:'专辑'});
function setup(t,resolve=async()=>new Response(wav()),onComplete){
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'archive-worker-')),root=path.join(tmp,'archive');fs.mkdirSync(root);
 const db=new DatabaseSync(':memory:'),settings={concurrency:2,quotaBytes:1000000,reserveBytes:0,retries:0,speedMB:0,folder:''};
 const create=()=>worker({db,root,settings:()=>settings,resolve,onComplete});const api=create();
 t.after(async()=>{await api.close();db.close();if(path.dirname(tmp)===os.tmpdir()&&path.basename(tmp).startsWith('archive-worker-'))fs.rmSync(tmp,{recursive:true,force:true});});
 return {tmp,root,api,settings,create};
}
async function until(api,id,status){
 for(let i=0;i<400;i++){const j=api.jobs().find(t=>t.id===id);if(j.status===status)return j;await delay(15);}
 assert.fail(JSON.stringify(api.jobs()));
}
test('no overwrite, hash dedup, persistent lookup and stale file detection',async t=>{
 const {api,root,create}=setup(t);const dir=path.join(root,'歌手','专辑');fs.mkdirSync(dir,{recursive:true});const original=path.join(dir,'歌手 - 歌曲.wav');fs.writeFileSync(original,'existing');
 const a=api.enqueue(song('a')),b=api.enqueue(song('a','netease'));assert.equal(api.enqueue(song('a')).id,a.id);
 const x=await until(api,a.id,'done'),y=await until(api,b.id,'done');assert.equal(x.path,y.path);assert.match(x.path,/\(1\)\.wav$/);assert.equal(fs.readFileSync(original,'utf8'),'existing');assert.equal(api.refresh().usedBytes,16052);
 await api.close();const next=create();assert.equal(next.lookup('qq','a'),x.path);fs.writeFileSync(path.join(root,x.path),'changed');assert.equal(next.lookup('qq','a'),null);await next.close();
});
test('quota includes external files and concurrent unknown-length writes, reserve and cleanup',async t=>{
 const {api,root,settings}=setup(t,async s=>new Response(wav(s.id)));settings.quotaBytes=17000;fs.writeFileSync(path.join(root,'.old'),Buffer.alloc(700));
 const ids=[1,2].map(i=>api.enqueue(song(i)).id);for(let i=0;i<200&&api.jobs().some(j=>['running','queued'].includes(j.status));i++)await delay(20);
 assert.deepEqual(api.jobs().map(j=>j.status).sort(),['done','failed']);assert.equal(api.refresh().usedBytes,16744);assert.ok(!fs.readdirSync(root).some(f=>f.endsWith('.part')));
 settings.reserveBytes=Number.MAX_SAFE_INTEGER;settings.quotaBytes=0;assert.match((await until(api,api.enqueue(song(3)).id,'failed')).error,/空间不足/);
});
test('missing root, traversal and symlink directory do not write outside root',async t=>{
 const {api,root,tmp,settings}=setup(t);const outside=path.join(tmp,'other');fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(root,'link'),process.platform==='win32'?'junction':'dir');
 for(const folder of ['../other','link','/missing']){settings.folder=folder;await until(api,api.enqueue(song(folder)).id,'failed');}
 assert.deepEqual(fs.readdirSync(outside),[]);fs.renameSync(root,path.join(tmp,'disabled'));await until(api,api.enqueue(song('missing')).id,'failed');assert.ok(!fs.existsSync(root));assert.equal(api.refresh().available,false);
});
test('active transfers report speed and ETA, and stop when host is removed',async t=>{
 const {api}=setup(t,async(s,signal,setHost)=>{
   setHost('music.test');return new Response(new ReadableStream({start(c){c.enqueue(wav());}}),{headers:{'content-length':'32088'}});
 });
 const {id}=api.enqueue(song('metrics'));await until(api,id,'running');
 for(let i=0;i<100&&!api.jobs()[0].bytes;i++)await delay(10);
 const j=api.jobs()[0];assert.ok(j.speedBps>0);assert.ok(j.etaSec>=1);
 api.restrictHosts(['music.test']);assert.equal(api.jobs()[0].status,'running');
 api.restrictHosts([]);const stopped=await until(api,id,'cancelled');assert.equal(stopped.speedBps,0);assert.equal(stopped.etaSec,null);
});
test('pause, cancel, priority and manual retry',async t=>{
 let count=0;const order=[];const {api,settings}=setup(t,async(s,signal)=>{order.push(s.id);if(!count++)await delay(5000,null,{signal});return new Response(wav())});settings.concurrency=1;
 const a=api.enqueue(song('a'));await until(api,a.id,'running');api.control(a.id,'pause');const b=api.enqueue(song('b')),c=api.enqueue(song('c'));api.control(c.id,'priority');api.control(b.id,'cancel');await until(api,c.id,'done');assert.equal(api.jobs().find(j=>j.id===a.id).status,'paused');api.control(a.id,'resume');await until(api,a.id,'done');api.control(b.id,'retry');await until(api,b.id,'done');assert.deepEqual(order,['a','c','a','b']);
});
test('reject truncated, non-audio and no-store responses without partial files',async t=>{
 const {api,root}=setup(t,async s=>[new Response(wav(),{headers:{'content-length':'19000'}}),new Response('not a song: invalid audio'),new Response(wav(),{headers:{'Cache-Control':'no-store'}}),new Response(wav(),{status:206})][+s.id]);
 for(let i=0;i<4;i++)await until(api,api.enqueue(song(i)).id,'failed');assert.equal(api.refresh().usedBytes,0);assert.ok(!fs.readdirSync(root).some(f=>f.endsWith('.part')));
});
test('retry a failed index without fetching a second copy',async t=>{
 let calls=0,attempts=0;const {api}=setup(t,async()=>{calls++;return new Response(wav())},async()=>{if(!attempts++)throw Error('private details')});const j=api.enqueue(song(1));const failed=await until(api,j.id,'failed');assert.match(failed.error,/入库失败/);assert.ok(!failed.error.includes('private'));api.control(j.id,'retry');await until(api,j.id,'done');assert.equal(calls,1);
});
