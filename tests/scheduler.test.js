'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const create = require('../src/scheduler');

const song = (id,source='netease') => ({id:String(id),source,title:`曲目${id}`});
const ids = rows => rows.map(t=>t.id);
function connection(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return db;
}

test('legacy queue is imported once without modifying source or reviving cleared tracks',t=>{
  const db=connection(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'jukebox-scheduler-'));
  const legacyFile=path.join(dir,'queue.json');
  t.after(()=>{if(path.dirname(dir)===os.tmpdir() && path.basename(dir).startsWith('jukebox-scheduler-')){fs.unlinkSync(legacyFile);fs.rmdirSync(dir);}});
  const text=JSON.stringify([{...song(1),uid:'old'}, {...song(2,'qq'),uid:'old'}]);
  fs.writeFileSync(legacyFile,text);
  let changes=0;
  const init=()=>create({db,legacyFile,onChange:()=>changes++});
  const s=init();
  assert.equal(changes,0);
  assert.deepEqual(ids(s.queue),['1','2']);
  assert.equal(s.queue[0].uid,'old');
  assert.notEqual(s.queue[1].uid,'old');
  s.clear();assert.equal(changes,1);
  assert.deepEqual(init().queue,[]);
  assert.equal(fs.readFileSync(legacyFile,'utf8'),text);
});

test('actual starts are idempotent across restarts; stale events do not advance, history capped at 100',t=>{
  const db=connection(t);
  let s=create({db});
  for(let i=0;i<105;i++){
    const item=s.add(song(i));
    assert.equal(s.started(item.uid),true);
    if(i===104)s=create({db});
    assert.equal(s.started(item.uid),false);
    assert.equal(s.next(item.uid),true);
    assert.equal(s.next(item.uid),false);
  }
  s.next(s.add(song('unplayed')).uid,'skipped');
  assert.equal(s.history.length,100);
  assert.equal(s.history[99].id,'5');
  assert.equal(s.history[0].reason,'ended');
  assert.equal(s.history[0].id,'104');
  assert.equal(s.history[0].auto,false);
  assert.ok(s.history[0].at>0);
});

test('persistent shuffle bag, source-specific deduplication and no consecutive repeats',t=>{
  const db=connection(t);let s=create({db});
  s.configure({enabled:false});
  for(let i=0;i<5;i++)assert.equal(s.save(song(i)),true);
  assert.equal(s.save(song(0)),false);
  assert.equal(s.save(song(0,'qq')),true);
  assert.equal(s.drop('qq',0),true);
  assert.equal(s.queue.length,0);
  s.configure({enabled:true});
  let last;
  for(let round=0;round<12;round++){
    const drawn=[];
    for(let i=0;i<5;i++){
      if(i===2){const remaining=ids(s.bag);s=create({db});assert.deepEqual(ids(s.bag),remaining);}
      const h=s.queue[0];assert.ok(h.auto);assert.notEqual(h.id,last);
      last=h.id;drawn.push(h.id);s.started(h.uid);s.next(h.uid);
    }
    assert.equal(new Set(drawn).size,5);
  }
  assert.equal(s.history[0].auto,true);
});

test('manual requests interrupt only automatic tracks when configured; dropping a song never interrupts it',t=>{
  const db=connection(t),s=create({db});s.save(song('auto'));s.save(song('other'));
  const first=s.queue[0];s.started(first.uid);s.add(song(1));
  assert.equal(s.queue[0],first);s.configure({immediate:true});
  assert.equal(s.history[0].reason,'interrupted');s.add(song(2));
  assert.deepEqual(ids(s.queue),['1','2']);
  s.next(s.queue[0].uid);s.next(s.queue[0].uid);
  assert.equal(s.queue[0].id,'other');s.drop('netease','other');
  assert.equal(s.queue[0].id,'other');s.configure({enabled:false});s.next(s.queue[0].uid);
  assert.deepEqual(s.queue,[]);assert.deepEqual(create({db}).settings,{enabled:false,immediate:true});
});

test('network failure retains requests, skips missing local files and retries in order after cooldown',t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const db=connection(t), available=s=>['cached','local'].includes(s.id);
  let s=create({db,available});
  const one=s.add(song('online'));s.add(song('second'));s.add(song('missing','local'));s.add(song('cached'));s.save(song('local','local'));
  s.failed(one.uid);assert.equal(s.failed(one.uid),false);
  assert.deepEqual(ids(s.deferred),['online','second','missing']);
  assert.equal(s.queue[0].id,'cached');assert.equal(s.history.length,0);
  s.next(s.queue[0].uid);assert.equal(s.queue[0].id,'local');
  s=create({db,available});s.retry();assert.equal(s.queue.length,1);
  t.mock.timers.tick(30001);s.retry();assert.deepEqual(ids(s.queue),['local','online','second']);
  assert.deepEqual(ids(s.deferred),['missing']);s.next(s.queue[0].uid);
  assert.equal(s.queue[0].id,'online');assert.notEqual(s.queue[0].uid,one.uid);
});

test('source cooldowns survive restart and recovery only retries the selected source',t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const db=connection(t);
  let s=create({db});
  const first=s.add(song(1));s.add(song(2));s.add(song(1,'qq'));
  s.failed(first.uid);
  assert.equal(s.queue[0].source,'qq');
  assert.deepEqual(ids(s.deferred),['1','2']);
  s.failed(s.queue[0].uid);
  s=create({db});s.add(song(3));s.add(song(4,'qq'));
  assert.deepEqual(s.queue,[]);
  assert.equal(s.recheck('netease'),true);
  assert.deepEqual(ids(s.queue),['1','2','3']);
  assert.notEqual(s.queue[0].uid,first.uid);
  assert.deepEqual(ids(s.deferred),['1','4']);
  assert.equal(s.recheck('netease'),false);
  t.mock.timers.tick(30001);s.retry();
  assert.deepEqual(ids(s.queue),['1','1','4','2','3']);
});

test('old global cooldown migrates only to sources with failed remote tracks',t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const db=connection(t),s=create({db});
  s.failed(s.add(song(1)).uid);
  const row=JSON.parse(db.prepare('SELECT payload FROM scheduler_state').get().payload);
  delete row.sourceUntil;row.offlineUntil=130000;
  db.prepare('UPDATE scheduler_state SET payload=?').run(JSON.stringify(row));
  const restored=create({db});restored.add(song(2));restored.add(song(3,'qq'));
  assert.deepEqual(ids(restored.deferred),['1','2']);
  assert.deepEqual(ids(restored.queue),['3']);
});

test('blocking skips only unstarted remote requests, preserving cached and playing heads',t=>{
  const denied=new Set(),s=create({db:connection(t),blocked:source=>denied.has(source),available:t=>t.id==='cached'||t.source==='local'});
  const old=s.add(song(1));s.add(song('cached'));s.add(song(2,'local'));s.add(song(3,'qq'));
  denied.add('netease');assert.equal(s.recheck('netease'),true);
  assert.deepEqual(ids(s.deferred),['1']);assert.equal(s.failed(old.uid),false);
  assert.equal(s.recheck('netease'),false);assert.equal(s.queue[0].id,'cached');
  s.next(s.queue[0].uid);assert.equal(s.queue[0].source,'local');
  s.next(s.queue[0].uid);const playing=s.queue[0];s.started(playing.uid);
  denied.add('qq');assert.equal(s.recheck('qq'),false);
  denied.delete('netease');assert.equal(s.recheck('netease'),true);
  assert.equal(s.queue[0],playing);assert.deepEqual(ids(s.queue),['3','1']);
});

test('automatic draw respects blocked sources and recovery does not interrupt immediate mode',t=>{
  let denied=true;
  const s=create({db:connection(t),blocked:source=>denied && source==='netease'});
  s.configure({immediate:true});s.save(song('auto'));
  assert.deepEqual(s.queue,[]);
  denied=false;s.recheck('netease');assert.equal(s.queue[0].id,'auto');
  s.save(song('other','qq'));denied=true;s.recheck('netease');
  const current=s.queue[0];assert.equal(current.id,'other');assert.ok(current.auto);
  s.started(current.uid);s.add(song('request'));
  assert.equal(s.queue[0],current);
  denied=false;s.recheck('netease');
  assert.deepEqual(ids(s.queue),['other','request']);
  assert.equal(s.queue[0],current);assert.equal(s.history[0].reason,'playing');
  assert.equal(s.recheck('netease'),false);
});

test('reordering, previous and jump use fresh identifiers to reject old playback events',t=>{
  const s=create({db:connection(t)});
  const a=s.add(song(1));s.add(song(2));s.add(song(3));s.add(song(4));
  s.move(3);assert.deepEqual(ids(s.queue),['1','4','2','3']);
  s.jump(2);assert.deepEqual(ids(s.queue),['2','4','3']);
  s.prev();assert.deepEqual(ids(s.queue),['1','2','4','3']);assert.equal(s.next(a.uid),false);
  s.remove(0);s.remove(1);assert.deepEqual(ids(s.queue),['2','3']);
});
