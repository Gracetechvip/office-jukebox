'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');

test('risk stops NetEase requests, persists through restart, leaves QQ and local playback available, and recovers only on manual check',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jukebox-provider-'));
  let attempts=0,exposed=false,app,host,cookie='',risk=true;
  const listen=async s=>{await new Promise(r=>s.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+s.address().port;};
  const provider=http.createServer((req,res)=>{
    exposed ||= req.url.includes('test-secret');
    const send=data=>res.end(JSON.stringify(data));
    if(req.url.startsWith('/login/status'))return send({data:{account:{},profile:{}}});
    if(req.url.startsWith('/inner/version'))return send({data:{version:'4.34.1'}});
    if(req.url.startsWith('/song/url/v1')){
      attempts++;
      if(risk){res.statusCode=400;return send({code:-460,message:'test-secret'});}
      return send({code:200,data:[{url:base+'/audio'}]});
    }
    if(req.url.startsWith('/song/urls'))return send({data:{q:{url:base+'/audio'}}});
    if(req.url==='/audio'){res.setHeader('Content-Type','audio/mpeg');return res.end('placeholder');}
    res.writeHead(404);res.end();
  });
  const base=await listen(provider);
  Object.assign(process.env,{DATA_DIR:path.join(dir,'data'),ARCHIVE_ROOT:path.join(dir,'archive'),MUSIC_ROOT:path.join(dir,'music'),NETEASE_URL:base,QQ_URL:base,NETEASE_COOKIE:'test-secret',MUSIC_SOURCES:'netease,qq',CACHE_MAX_MB:'2',PREFETCH_COUNT:'2'});
  fs.mkdirSync(process.env.MUSIC_ROOT);fs.mkdirSync(process.env.ARCHIVE_ROOT);
  const stop=async()=>{if(app)await new Promise(r=>app.close(r));delete require.cache[require.resolve('../server')];app=null;};
  t.after(async()=>{await stop();provider.close();fs.rmSync(dir,{force:true,recursive:true,maxRetries:5});});
  const call=(p,body,session=cookie)=>fetch(host+'/api/'+p,{method:body?'POST':'GET',headers:{cookie:session,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  const get=async p=>(await call(p)).json();
  const admin='admin/sources';
  host=await listen(app=require('../server'));
  assert.equal((await call(admin)).status,401);
  cookie=(await call('auth/setup',{account:'owner',password:'local-test-only'})).headers.get('set-cookie').split(';')[0];
  const ne={source:'netease',id:'1',title:'Synthetic',artist:'Test',album:'Album',duration:1};
  await call('queue/add',ne);await call('queue/add',{source:'qq',id:'q',title:'Second'});
  for(let i=0;i<80&&!(await get('cache')).files;i++)await delay(25);
  const state=await get(admin);
  assert.equal(state.sources[0].code,'-460');assert.ok(!JSON.stringify(state).includes('test-secret'));
  assert.equal((await get('queue')).queue[0].source,'qq');
  assert.equal((await get('queue')).deferred[0].id,'1');
  assert.equal(await (await call('stream/q?source=qq')).text(),'placeholder');
  assert.equal((await call('stream/1?source=netease')).status,503);
  assert.equal((await call('search?source=netease&q=test')).status,503);
  assert.equal(attempts,1);
  await stop();host=await listen(app=require('../server'));
  assert.equal((await get(admin)).sources[0].code,'-460');
  assert.equal((await call('stream/1?source=netease')).status,503);assert.equal(attempts,1);
  assert.equal((await call(admin,{action:'configure',source:'netease',settings:{cache:false,quality:'higher'}})).status,200);
  assert.equal((await get(admin)).sources[0].code,'-460');
  risk=false;
  assert.equal((await call(admin,{action:'check',source:'netease'})).status,200);
  const row=(await get(admin)).sources[0];assert.equal(row.loggedIn,true);assert.equal(row.playable,true);
  assert.equal(row.version,'4.34.1');assert.equal(row.blocked,'');assert.equal(attempts,2);assert.equal(exposed,false);
  assert.equal((await get('queue')).queue[1].id,'1');
  assert.equal((await call(admin,{action:'check',source:'netease'})).status,429);
  assert.equal((await call(admin,{action:'storage'})).status,200);assert.equal((await get(admin)).storage.length,7);
  const wav=Buffer.alloc(16044);wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(16000,40);
  fs.writeFileSync(path.join(process.env.MUSIC_ROOT,'test.wav'),wav);
  await call('admin/library/scan',{});
  for(let i=0;i<100&&(await get('admin/library')).scanning;i++)await delay(25);
  const local=(await get('admin/library')).songs[0];
  const edit=await fetch(host+'/api/admin/library/'+local.id,{method:'PATCH',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(ne)});
  assert.equal(edit.status,200);
  await call(admin,{action:'match',enabled:true});
  const audio=await call('stream/1?source=netease');assert.equal(audio.status,200);
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()),wav);assert.equal(attempts,2);
});
