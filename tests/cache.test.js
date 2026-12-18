const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout:wait} = require('node:timers/promises');
async function listen(s) {
  s.listen(0,'127.0.0.1'); await once(s,'listening');
  return `http://127.0.0.1:${s.address().port}`;
}
test('persistent mixed queue and offline audio', async t=>{
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'jukebox-test-'));
  let offline=false, calls=0, app;
  const upstream = http.createServer((req,res)=>{
    calls++;
    if(offline) {res.writeHead(503);return res.end();}
    const u=new URL(req.url,base);
    if(u.pathname==='/song/url/v1') return res.end(JSON.stringify({data:[{url:base+'/ne'}]}));
    if(u.pathname==='/song/urls') return res.end(JSON.stringify({data:{1:{url:base+'/qq'}}}));
    res.writeHead(200,{'Content-Type':'audio/mpeg'}); res.end(u.pathname+'/abcdef');
  });
  const base=await listen(upstream);
  Object.assign(process.env,{DATA_DIR:dir,NETEASE_URL:base,QQ_URL:base,MUSIC_SOURCES:'netease,qq',PREFETCH_COUNT:'2',CACHE_MAX_MB:'2'});
  t.after(async()=>{await new Promise(r=>app.close(r));upstream.close(); if(path.dirname(dir)===require('node:os').tmpdir() && path.basename(dir).startsWith('jukebox-test-'))fs.rmSync(dir,{recursive:true});});
  let host=await listen(app=require('../server'));
  const get=async p=>(await fetch(host+'/api/'+p)).json();
  let cookie='';
  const post=async(p,b,id='')=>{
    const r=await fetch(host+'/api/'+p,{method:'POST',body:JSON.stringify(b),headers:{'Content-Type':'application/json','X-Player-Id':id,cookie}});
    if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
    assert.equal(r.status,200,p);return r.json();
  };
  for(const [source,id] of [['netease',1],['qq',1],['netease',2]]) await post('queue/add',{source,id});
  for(let i=0;i<80 && (await get('cache')).files!==3;i++)await wait(25);
  assert.equal((await get('cache')).files,3);
  const count=calls; offline=true;
  await new Promise(r=>app.close(r)); delete require.cache[require.resolve('../server')];
  host=await listen(app=require('../server'));
  const q=(await get('queue')).queue;
  assert.equal(q.length,3);
  await post('auth/setup',{account:'testowner',password:'test-only-123'});
  const {code}=await post('admin/action',{action:'pair'});
  const {id}=await post('player/claim',{pairCode:code});
  await post('player/heartbeat',{id,uid:q[0].uid,position:119.9,duration:120,playing:true});
  await wait(2700);
  assert.equal((await get('queue')).queue[0].uid,q[0].uid);
  const stream=range=>fetch(host+'/api/stream/1?source=netease',{headers:{Range:range,cookie}});
  const r=await stream('bytes=0-1'); assert.equal(r.status,206);assert.equal(await r.text(),'/n');
  assert.equal(await (await stream('bytes=-3')).text(),'def');
  assert.equal((await stream('bytes=50-')).status,416);
  for(let i=0;i<2;i++) await post('queue/next',{expectUid:q[0].uid},id);
  assert.equal((await get('queue')).queue[0].uid,q[1].uid);
  assert.equal(await (await fetch(host+'/api/stream/1?source=qq',{headers:{cookie}})).text(),'/qq/abcdef');
  assert.equal(calls,count);
  assert.equal((await fetch(host+'/api/stream/99',{headers:{cookie}})).status,503);
  assert.equal((await get('queue')).queue.length,2);
  offline=false;
  assert.equal((await fetch(host+'/api/stream/99',{headers:{cookie}})).status,200);
});

test('play page retries same track at last position and resends lost ended', async ()=>{
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname,'..','public','play.html'),'utf8');
  const elements = {}, events = {}, timers = [], sent = [];
  const document = {addEventListener(){},getElementById(id){
    return elements[id] ||= {style:{},querySelectorAll(){return [];},addEventListener(k,fn){events[id+k]=fn;},load(){this.currentTime=0;},play(){return Promise.resolve();}};
  }};
  const queue = [{uid:'a',id:1,title:'A',source:'qq'}];
  let now=1000;
  const fetch = async (p,opt)=>{
    if(p.endsWith('/next')) { sent.push(JSON.parse(opt.body).expectUid); throw Error('offline'); }
    return {ok:true,status:200,json:async()=>({id:'test',queue})};
  };
  const tick=()=>new Promise(r=>setImmediate(r));
  vm.runInNewContext(html.split('<script>')[1].split('</script>')[0],{
    document,window:{addEventListener(){}},navigator:{},fetch,Date:{now:()=>now},setInterval(fn,delay){timers[delay]=fn;}
  });
  await tick(); elements.startBtn.onclick(); await tick();
  const audio=elements.audio;
  Object.assign(audio,{readyState:4,duration:160,currentTime:61});events.audiotimeupdate();
  audio.error={code:2}; events.audioerror(); now+=3000; timers[2500](); await tick();
  assert.equal(audio.currentTime,0); audio.error=null; events.audioloadedmetadata();
  assert.equal(audio.currentTime,61);assert.deepEqual(sent,[]);
  audio.ended=true;events.audioended(); await tick(); timers[2500]();await tick();
  assert.deepEqual(sent,['a','a']);
});
