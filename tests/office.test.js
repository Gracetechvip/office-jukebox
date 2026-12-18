'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const office = require('../src/office');
const scheduler = require('../src/scheduler');

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now = 1700000000000;
  t.mock.method(Date,'now',()=>now);
  const env = {db, tick(ms){now+=ms;}, restart(){
    env.scheduler = scheduler({db});
    env.policy = office({db,scheduler:env.scheduler});
  }};
  env.restart();
  env.browser = ()=>{
    const req = {headers:{cookie:'lang=zh'}};
    const res = {setHeader(name,value){
      assert.equal(name,'Set-Cookie');
      assert.match(value,/HttpOnly/);
      req.headers.cookie+='; '+value.split(';')[0];
    }};
    return {req,add:(id,source='netease')=>env.policy.add(req,res,{id,source})};
  };
  return env;
}
const rejected = (status,pattern) => error=>error.status===status && pattern.test(error.publicMessage);

test('disabled defaults do not identify visitors; strict patches are atomic and persistent',t=>{
  const env=setup(t), user=env.browser();
  assert.deepEqual(env.policy.settings(),{intervalSec:0,maxPending:0,cooldownMin:0});
  user.add(1);user.add(1);
  assert.equal(user.req.headers.cookie,'lang=zh');
  const max={intervalSec:3600,maxPending:100,cooldownMin:1440};
  assert.deepEqual(env.policy.configure(max),max);
  for (const patch of [null,[],{bogus:1},{maxPending:101},{cooldownMin:1441},{intervalSec:3601},
    {maxPending:0,intervalSec:-1},{maxPending:'1'},{cooldownMin:1.2},{intervalSec:false}]) {
    assert.throws(()=>env.policy.configure(patch),rejected(400,/./));
  }
  env.restart();
  assert.deepEqual(env.policy.settings(),max);
  assert.deepEqual(env.policy.configure({maxPending:0}),{...max,maxPending:0});
});

test('interval follows HttpOnly cookie across restart, not shared IP; rejection does not extend it',t=>{
  const env=setup(t), a=env.browser(), b=env.browser();
  env.policy.configure({intervalSec:10});
  const item=a.add(1);
  assert.equal(item,env.scheduler.queue[0]);
  assert.deepEqual(Object.keys(item).sort(),['addedAt','auto','id','source','uid']);
  b.add(2);
  assert.notEqual(a.req.headers.cookie,b.req.headers.cookie);
  env.restart();env.tick(9999);
  assert.throws(()=>a.add(3),rejected(429,/1 秒/));
  assert.equal(env.scheduler.queue.length,2);
  env.tick(1);a.add(3);
});

test('global cooldown keys by source and normalized id even after clearing the queue',t=>{
  const env=setup(t), a=env.browser(), b=env.browser();
  env.policy.configure({cooldownMin:2});
  a.add(1);env.scheduler.clear();env.restart();
  b.add(1,'qq');env.tick(119999);
  assert.throws(()=>b.add('1'),rejected(429,/分钟/));
  env.tick(1);b.add('1');
});

test('pending excludes current, separates same-millisecond requests and releases removed slots',t=>{
  const env=setup(t), a=env.browser(), b=env.browser();
  env.policy.configure({maxPending:1});
  a.add(1);b.add(1);a.add(2);
  assert.throws(()=>a.add(3),rejected(429,/待播/));
  env.scheduler.remove(2);a.add(3);
  env.scheduler.next(env.scheduler.queue[0].uid);b.add(4);
});

test('deferred counts even after restart, day-long delay and retry with replaced uid',t=>{
  const env=setup(t), a=env.browser(), b=env.browser();
  env.policy.configure({maxPending:1});
  const item=a.add(1);
  env.scheduler.failed(item.uid);env.restart();
  assert.throws(()=>a.add(2),rejected(429,/待播/));
  env.tick(86400001);b.add(3);env.scheduler.retry();
  assert.notEqual(env.scheduler.queue[1].uid,item.uid);
  assert.throws(()=>a.add(2),rejected(429,/待播/));
  env.scheduler.next(env.scheduler.queue[0].uid);a.add(2);
});
