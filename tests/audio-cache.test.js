'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate:tick,setTimeout:wait} = require('node:timers/promises');
const createCache = require('../src/audio-cache');
const a = {source:'netease',id:1,uid:'a'}, b = {source:'qq',id:1,uid:'b'};
const audio = headers=>new Response('sound',{headers:{'content-type':'audio/mpeg',...headers}});
const head = {method:'HEAD',headers:{}};
const response = {writeHead(status,h){assert.equal(status,200);assert.equal(h['X-Jukebox-Cache'],'HIT');},end(){}};

function fixture(t,queue,resolve,options={},quality={},fetch=()=>audio(),limit=1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'audio-cache-test-'));
  const old = {CACHE_MAX_MB:process.env.CACHE_MAX_MB,PREFETCH_COUNT:process.env.PREFETCH_COUNT};
  Object.assign(process.env,{CACHE_MAX_MB:String(limit),PREFETCH_COUNT:'5'});
  t.mock.method(globalThis,'fetch',fetch);
  const cache = createCache(dir,quality,resolve,()=>queue,()=>[],options);
  t.after(()=>{
    cache.close();
    for (const [k,v] of Object.entries(old)) if (v===undefined) delete process.env[k]; else process.env[k]=v;
    if (path.dirname(dir)===os.tmpdir() && path.basename(dir).startsWith('audio-cache-test-')) fs.rmSync(dir,{recursive:true,force:true});
  });
  return cache;
}

test('blocked misses never resolve, hits remain playable, local matches skip prefetch',async t=>{
  let blocked='netease';
  const calls=[];
  const cache=fixture(t,[a,b,{...a,id:2,uid:'c'}],song=>{calls.push(song.uid);return 'url';}, {
    blocked:s=>s===blocked?'音源风控':'',local:song=>song.id===2
  });
  cache.warm();
  await assert.rejects(cache.serve(head,response,a,assert.fail),{code:'SOURCE_BLOCKED'});
  await cache.serve(head,response,b,assert.fail);
  blocked='qq';
  await cache.serve(head,response,b,assert.fail);
  assert.deepEqual(calls,['b']);
  blocked='netease';
  assert.deepEqual(cache.status().tracks.map(x=>[x.state,x.ready]),[['blocked',false],['ready',true],['local',true]]);
});

test('disabled source streams directly while another caches normally',async t=>{
  const calls=[];
  const cache=fixture(t,[a,b],song=>song.source,{enabled:s=>s==='qq'}, {},url=>{calls.push(url);return audio();});
  cache.warm();
  assert.equal(await cache.serve(head,response,a,u=>u),'netease');
  await cache.serve(head,response,b,assert.fail);
  assert.deepEqual(calls,['qq']);
  assert.equal(cache.status().tracks[0].state,'disabled');
});

test('reset during resolution discards old URL and respects runtime quality and unrelated failures',async t=>{
  let release;
  const old = new Promise(r=>{release=r;});
  const quality={netease:'old'}, downloads=[];
  const cache=fixture(t,[b,a],song=>{
    if (song===b) throw Object.assign(Error('secret'),{code:'LOGIN'});
    return quality.netease==='old'?old:'new';
  },{},quality,url=>{downloads.push(url);return audio();});
  cache.warm(); await tick(); cache.warm(); await tick();
  assert.equal(cache.status().tracks[1].loading,true);
  quality.netease='new'; cache.reset('netease'); release('old');
  await cache.serve(head,response,a,assert.fail);
  assert.deepEqual(downloads,['new']);
  assert.match(cache.status().tracks[0].label,/登录/);
  quality.netease='old'; assert.equal(cache.has(a),false);
});

test('blocking during resolution frees the warm slot without downloading stale media',async t=>{
  let release, blocked=false;
  const calls=[];
  const cache=fixture(t,[a,b],song=>song===a?new Promise(r=>{release=r;}):'qq',{
    blocked:s=>blocked && s==='netease'?'暂停':''
  },{},url=>{calls.push(url);return audio();});
  cache.warm(); await tick(); blocked=true; cache.warm(); release('stale');
  await cache.serve(head,response,b,assert.fail);
  assert.deepEqual(calls,['qq']);
});

test('cache failures use controlled labels, permit online playback and recover on reset',async t=>{
  let mode;
  const cache=fixture(t,[a],()=> 'url',{}, {},()=>{
    if (mode==='no-store') return audio({'cache-control':'private, no-store'});
    if (mode==='large') return audio({'content-length':'2000000'});
    if (mode) throw Object.assign(Error('secret'),{code:mode});
    return audio();
  });
  for (const [code,match] of [['no-store',/禁止存储/],['large',/容量/],['EACCES',/权限/],['ENOSPC',/容量/],['ECONNRESET',/网络/]]) {
    mode=code; cache.reset(a.source);
    assert.equal(await cache.serve(head,response,a,u=>u),'url');
    const row=cache.status().tracks[0];
    assert.equal(row.state,'failed'); assert.match(row.label,match); assert.doesNotMatch(row.label,/secret/);
  }
  mode=null; cache.reset(a.source);
  for (let i=0;i<100 && !cache.has(a);i++) await wait(10);
  assert.equal(cache.has(a),true);
});

test('zero cache limit retains safe errors and permits immediate online retry',async t=>{
  let error,blocked='音源暂停';
  const cache=fixture(t,[a],()=>{
    if (error) throw Object.assign(Error('secret'),{code:error});
    return 'url';
  },{blocked:()=>blocked},{},assert.fail,0);
  assert.equal(cache.status().tracks[0].label,blocked); blocked='';
  for (const [code,match] of [['-460',/风控/],['TIMEOUT',/超时/],['LOGIN',/登录/],['OFFLINE',/离线/],['NO_URL',/地址/],['NO_RIGHTS',/权限/]]) {
    error=code;
    await assert.rejects(cache.serve(head,response,a,assert.fail),{code});
    assert.match(cache.status().tracks[0].label,match);
    assert.doesNotMatch(JSON.stringify(cache.status()),/secret/);
  }
  error=null;
  assert.equal(await cache.serve(head,response,a,u=>u),'url');
  assert.equal(cache.status().tracks[0].state,'disabled');
});
