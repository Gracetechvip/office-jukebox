'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const sources = require('../src/sources');

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now = 1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const changes = [];
  const open = ()=>sources({db,names:['netease','qq'],quality:{netease:'exhigh',qq:'M500'},
    onChange:source=>changes.push(source)});
  return {s:open(),open,db,changes,tick:ms=>{ now+=ms; }};
}

test('settings are validated atomically, persisted and isolated per source', t=>{
  const {s,open,changes} = setup(t);
  assert.deepEqual(s.settings('qq'),{enabled:true,cache:true,quality:'M500'});
  assert.throws(()=>s.guard('local'),{status:400,code:'UNKNOWN_SOURCE'});
  for (const patch of [null,[],{enabled:0},{cache:'true'},{code:''},{enabled:false,quality:'hires'}])
    assert.throws(()=>s.configure('qq',patch),{status:400});
  assert.equal(s.blocked('qq'),'');
  const patch = {enabled:false,cache:false,quality:'M800'};
  s.configure('qq',patch);
  s.configure('qq',patch);
  assert.deepEqual(open().settings('qq'),patch);
  assert.throws(()=>s.guard('qq'),{code:'DISABLED',publicMessage:s.blocked('qq')});
  assert.equal(s.settings('netease').quality,'exhigh');
  assert.deepEqual(changes,['qq']);
});

test('only a verified playable probe clears persistent -460', async t=>{
  const {s,open,tick,changes} = setup(t);
  s.failure('netease','-460');
  s.success('netease');
  for (const code of ['NO_RIGHTS','NO_URL','LOGIN','OFFLINE','TIMEOUT']) s.failure('netease',code);
  assert.deepEqual(changes,['netease']);
  s.guard('qq');
  s.configure('netease',{enabled:false});
  s.configure('netease',{enabled:true});
  for (const playable of [false,null,'true',undefined]) {
    const row = await open().probe('netease',async()=>({loggedIn:true,playable}));
    assert.match(row.blocked,/-460/);
    assert.throws(()=>s.guard('netease'),{status:503,code:'-460'});
    tick(30_000);
  }
  const row = await s.probe('netease',async()=>({loggedIn:true,playable:true,version:'v4.2.1'}));
  assert.equal(row.version,'v4.2.1');
  assert.equal(row.blocked,'');
  assert.deepEqual(row,open().snapshot()[0]);
  assert.equal(changes.length,4);
});

test('track errors stay local; login expiry blocks until playback verified', async t=>{
  const {s,open,tick} = setup(t);
  for (const code of ['NO_URL','NO_RIGHTS']) {
    s.failure('qq',code);
    assert.equal(s.snapshot()[1].code,code);
    s.guard('qq');
  }
  await s.probe('qq',async()=>({loggedIn:false,playable:false,code:'LOGIN'}));
  s.success('qq');
  assert.throws(()=>open().guard('qq'),{code:'LOGIN'});
  tick(30_000);
  await s.probe('qq',async()=>({loggedIn:true,playable:true}));
  s.guard('qq');
});

test('one immediate retry, then bounded backoff, expiry and reset', t=>{
  const {s,open,tick,changes} = setup(t);
  s.failure('qq','OFFLINE');
  open().guard('qq');
  for (const delay of [30,60,120,240,300,300]) {
    s.failure('qq','TIMEOUT');
    s.failure('qq','NO_URL');
    assert.equal(open().snapshot()[1].retryAt,Date.now()+delay*1000);
    tick(delay*1000-1);
    assert.throws(()=>s.guard('qq'),{code:'TIMEOUT'});
    tick(1);
    s.guard('qq');
  }
  assert.equal(changes.length,12);
  s.success('qq');
  s.failure('qq','OFFLINE');
  s.guard('qq');
});

test('manual probes serialize, throttle across restarts and cannot undo newer risk', async t=>{
  const {s,open} = setup(t);
  const pending = Promise.withResolvers();
  const result = s.probe('qq',()=>pending.promise);
  await assert.rejects(s.probe('netease',async()=>assert.fail()),{status:429});
  s.failure('qq',-460);
  s.configure('qq',{cache:false});
  pending.resolve({playable:true});
  const row = await result;
  assert.equal(row.cache,false);
  assert.equal(row.code,'-460');
  await assert.rejects(open().probe('qq',async()=>assert.fail()),{status:429});
});

test('upstream messages, unexpected versions and thrown secrets never leave the probe', async t=>{
  const {s,db} = setup(t);
  const secret = 'Cookie=PRIVATE';
  const row = await s.probe('qq',async()=>({message:secret,code:'-460',version:secret}));
  assert.equal(row.code,'-460');
  await assert.rejects(s.probe('netease',async()=>{ throw new Error(secret); }),err=>
    err.status === 503 && err.code === 'OFFLINE' && !err.publicMessage.includes(secret) && !err.stack.includes(secret));
  assert.doesNotMatch(JSON.stringify(s.snapshot()),/PRIVATE/);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM source_state').all()),/PRIVATE/);
});
