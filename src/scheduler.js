'use strict';

const fs = require('node:fs');
const {randomUUID, randomInt} = require('node:crypto');

const key = song => JSON.stringify([song.source, String(song.id)]);
const request = (song, auto = false) => ({...song, uid: randomUUID(), auto, addedAt: Date.now()});
const RETRY_MS = 30000;

function metadata(song) {
  // Playback job identifiers, retry deadlines and history fields must not be
  // copied into the permanent playlist or reused by a later playback job.
  const {uid, auto, addedAt, retryAt, at, reason, ...rest} = song;
  if (rest.id == null || !String(rest.id) || !rest.source) throw new TypeError('Invalid song');
  return {...rest, id:String(rest.id)};
}

function migrate(file) {
  const queue = [];
  if (file && fs.existsSync(file)) {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(rows)) throw Error('Legacy queue must be an array');
    const uids = new Set();
    for (const row of rows) {
      const item = request(metadata({...row, source:row.source || 'netease'}));
      if (row.uid && !uids.has(String(row.uid))) item.uid = String(row.uid);
      if (Number.isFinite(row.addedAt)) item.addedAt = row.addedAt;
      uids.add(item.uid);
      queue.push(item);
    }
  }
  return {queue,playlist:[],history:[],back:[],bag:[],deferred:[],cooldown:{},
    sourceUntil:{}, last:null, settings:{enabled:true,immediate:false}};
}

module.exports = function scheduler({db, legacyFile, available = t => t.source==='local', blocked = () => false, onChange = () => {}}) {
  // One SQLite row is the atomic checkpoint for queue + bag + history. A
  // partially applied transition (e.g. history saved without advancing) is
  // never visible after restart. The old queue.json is intentionally untouched.
  db.exec('CREATE TABLE IF NOT EXISTS scheduler_state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)');
  const read = db.prepare('SELECT payload FROM scheduler_state WHERE id=1');
  const write = db.prepare('INSERT OR REPLACE INTO scheduler_state (id,payload) VALUES(1,?)');
  const old = read.get();
  function load(row) {
    if (!row) return migrate(legacyFile);
    const saved = JSON.parse(row.payload);
    if (!saved.sourceUntil) {
      // Older checkpoints record the failed tracks as well as a global deadline.
      saved.sourceUntil = {};
      for (const [k,until] of Object.entries(saved.cooldown)) {
        const [source] = JSON.parse(k);
        if (source!=='local' && until>Date.now()) saved.sourceUntil[source]=Math.max(saved.sourceUntil[source]||0,until);
      }
      delete saved.offlineUntil;
    }
    return saved;
  }
  let state = load(old);
  if (!old || old.payload!==JSON.stringify(state)) write.run(JSON.stringify(state));

  function commit(op) {
    let result;
    try {
      result = op();
      if (result === false) return false;
      write.run(JSON.stringify(state));
    } catch (error) {
      state = load(read.get());
      throw error;
    }
    onChange();
    return result;
  }
  const matches = uid => !!uid && uid === state.queue[0]?.uid;
  function remote(song) { return song.source !== 'local'; }
  function ready(song, now) {
    if ((state.cooldown[key(song)] || 0) > now) return false;
    return (remote(song) && now >= (state.sourceUntil[song.source] || 0) && !blocked(song.source)) || available(song)===true;
  }
  function shuffleBag() {
    const bag = state.playlist.map(key);
    for (let i=bag.length-1; i>0; --i) {
      const j=randomInt(i+1);
      [bag[i],bag[j]]=[bag[j],bag[i]];
    }
    state.bag = bag;
  }
  function draw(now) {
    const songs = new Map(state.playlist.map(song=>[key(song),song]));
    let candidates = state.bag.filter(k=>songs.has(k) && ready(songs.get(k),now));
    if (!candidates.length) {
      if (!state.playlist.some(t=>ready(t,now))) return;
      shuffleBag();
      candidates = state.bag.filter(k=>ready(songs.get(k),now));
    }
    const chosen = candidates.find(k=>k!==state.last) || candidates[0];
    if (!chosen) return;
    state.bag.splice(state.bag.indexOf(chosen),1);
    state.queue.push(request(songs.get(chosen),true));
  }
  function finish(reason, remember = true) {
    const song = state.queue.shift();
    if (!song) return;
    state.last = key(song);
    const entry = state.history[0];
    if (entry?.uid === song.uid) entry.reason = reason;
    if (remember) {
      state.back.push(metadata(song));
      if (state.back.length>100) state.back.shift();
    }
    return song;
  }
  function hold(song, now) {
    if (!song.auto) state.deferred.push({...song,retryAt: now+RETRY_MS});
  }
  function schedule() {
    const now = Date.now();
    // Only interrupt the current background track for a playable request.
    if (state.queue[0]?.auto && state.settings.immediate && state.queue.slice(1).some(t=>ready(t,now))) {
      finish('interrupted');
    }
    while (state.queue.length && !matches(state.history[0]?.uid) && !ready(state.queue[0],now)) hold(state.queue.shift(),now);
    if (!state.queue.length && state.settings.enabled) draw(now);
  }
  function restore(due) {
    if (!due.length) return;
    const selected = new Set(due);
    state.deferred = state.deferred.filter(t=>!selected.has(t));
    // Preserve the active track, restore requests in their original order.
    state.queue.splice(state.queue.length?1:0,0,...due.map(t=>({...request(metadata(t)),addedAt:t.addedAt})));
  }
  function recheck(source) {
    if (!source || source==='local') return false;
    const head=state.queue[0], now=Date.now();
    if (blocked(source)) {
      if (head?.source!==source || matches(state.history[0]?.uid) || ready(head,now)) return false;
      return commit(()=>{schedule();return true;});
    }
    return commit(()=>{
      let changed=Object.hasOwn(state.sourceUntil,source);
      delete state.sourceUntil[source];
      for (const k of Object.keys(state.cooldown)) {
        if (JSON.parse(k)[0]!==source) continue;
        delete state.cooldown[k];changed=true;
      }
      const due=state.deferred.filter(t=>t.source===source && ready(t,now));
      restore(due);
      // Notifications from helpers must never preempt even an immediate-mode auto track.
      if (!state.queue.length && state.settings.enabled && state.playlist.some(t=>t.source===source && ready(t,now))) draw(now);
      return changed || !!due.length || head!==state.queue[0];
    });
  }
  function retry() {
    const now = Date.now();
    const due = state.deferred.filter(t=>t.retryAt<=now && ready(t,now));
    const canStart = !state.queue.length && state.settings.enabled && state.playlist.some(t=>ready(t,now));
    const clocks=[state.cooldown,state.sourceUntil];
    if (!due.length && !canStart && !clocks.some(c=>Object.values(c).some(deadline=>deadline<=now))) return false;
    return commit(()=>{
      for (const clock of clocks) for (const k in clock) if(clock[k]<=now) delete clock[k];
      restore(due);
      if (!state.queue.length || (due.length && state.queue[0].auto)) schedule();
      return true;
    });
  }
  function validIndex(index) { return Number.isInteger(index) && index>=0 && index<state.queue.length; }
  return {
    get queue(){return state.queue;},
    get playlist(){return state.playlist;},
    get history(){return state.history;},
    get settings(){return state.settings;},
    get deferred(){return state.deferred;},
    get bag(){return state.bag.map(k=>state.playlist.find(t=>key(t)===k));},
    add(song) {
      const item = request(metadata(song));
      return commit(()=>{
        state.queue.push(item);
        if (state.queue.length===1 || state.queue[0].auto) schedule();
        return item;
      });
    },
    started(uid) {
      if (!matches(uid) || state.history[0]?.uid===uid) return false;
      return commit(()=>{
        state.history.unshift({...state.queue[0],at:Date.now(),reason:'playing'});
        state.history.length=Math.min(state.history.length,100);
        return true;
      });
    },
    next(expectUid, reason='ended') {
      if (!matches(expectUid)) return false;
      return commit(()=>{finish(reason);schedule();return true;});
    },
    failed(expectUid) {
      if (!matches(expectUid)) return false;
      return commit(()=>{
        const item=finish('failed',false), now=Date.now();
        state.cooldown[key(item)]=now+RETRY_MS;
        if (remote(item)) state.sourceUntil[item.source]=now+RETRY_MS;
        hold(item,now);schedule();return true;
      });
    },
    retry,
    recheck,
    prev() {
      if (!state.back.length) return false;
      return commit(()=>{
        const previous=state.back.pop();
        const restore=finish('previous',false);
        if (restore && !restore.auto) state.queue.unshift(request(metadata(restore)));
        state.queue.unshift(request(previous));schedule();return true;
      });
    },
    jump(index) {
      if (!validIndex(index) || !index) return false;
      return commit(()=>{
        const [item]=state.queue.splice(index,1);
        finish('skipped');state.queue.unshift(item);schedule();return true;
      });
    },
    remove(index) {
      if (!validIndex(index)) return false;
      return commit(()=>{
        if (!index){finish('removed');schedule();} else state.queue.splice(index,1);
        return true;
      });
    },
    clear() {
      return commit(()=>{finish('cleared');state.queue=[];state.deferred=[];schedule();return true;});
    },
    move(index) {
      if (!validIndex(index) || index<1) return false;
      return commit(()=>{state.queue.splice(1,0,state.queue.splice(index,1)[0]);return true;});
    },
    save(song) {
      const data=metadata(song);
      if(state.playlist.some(t=>key(t)===key(data)))return false;
      return commit(()=>{
        state.playlist.push(data);
        state.bag.splice(randomInt(state.bag.length+1),0,key(data));
        if(!state.queue.length)schedule();
        return true;
      });
    },
    drop(source,id) {
      const k=key({source,id});
      if(!state.playlist.some(t=>key(t)===k))return false;
      return commit(()=>{
        state.playlist=state.playlist.filter(t=>key(t)!==k);
        state.bag=state.bag.filter(t=>t!==k);return true;
      });
    },
    configure(patch) {
      return commit(()=>{
        for(const field of ['enabled','immediate'])if(typeof patch[field]==='boolean')state.settings[field]=patch[field];
        if(!state.queue.length || state.queue[0].auto)schedule();
        return true;
      });
    },
    shuffle() {return commit(()=>{shuffleBag();return true;});},
  };
};
