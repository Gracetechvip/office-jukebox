'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const mediaFetch = require('./media-fetch');

module.exports = function createCache(dir, quality, resolve, getQueue, upcoming=()=>[]) {
  const limit = Math.max(0, Number(process.env.CACHE_MAX_MB ?? 2048)) * 1048576;
  const ahead = Math.min(5, Math.max(0, parseInt(process.env.PREFETCH_COUNT ?? '2', 10) || 0));
  const entries = new Map(), jobs = new Map(), failed = new Map();
  const types = { mp3:'audio/mpeg', flac:'audio/flac', ogg:'audio/ogg', m4a:'audio/mp4', wav:'audio/wav', aac:'audio/aac' };
  const key = t => createHash('sha256').update(JSON.stringify([t.source,quality[t.source],String(t.id)])).digest('hex');
  let bytes = 0;
  function evict() {
    if (bytes <= limit) return;
    const pinned = new Set(pendingTracks().map(key));
    const sorted = [...entries].sort(([a,x],[b,y]) => Number(pinned.has(a))-Number(pinned.has(b)) || x.at-y.at);
    for (const [k,e] of sorted) {
      if (bytes <= limit) break;
      if (e.readers) continue;
      try { fs.rmSync(e.file, {force:true}); } catch { continue; }
      entries.delete(k); bytes -= e.size;
      if (pinned.has(k)) failed.set(k,Date.now()+300000);
    }
  }
  if (limit) {
    fs.mkdirSync(dir, {recursive:true});
    for (const name of fs.readdirSync(dir)) {
      const [k,ext] = name.split('.');
      if (!/^[a-f0-9]{64}$/.test(k) || name !== k+'.'+ext) continue;
      const file = path.join(dir,name);
      if (ext === 'part') { fs.rmSync(file,{force:true}); continue; }
      if (!Object.hasOwn(types,ext)) continue;
      const st = fs.lstatSync(file);
      if (!st.isFile() || !st.size) continue;
      entries.set(k,{file,size:st.size,at:st.mtimeMs,mime:types[ext],readers:0}); bytes += st.size;
    }
    evict();
  }
  function lookup(k) {
    const e = entries.get(k);
    if (e && !fs.existsSync(e.file)) { entries.delete(k); bytes -= e.size; return; }
    return e;
  }
  async function download(k, url, controller) {
    if (!url) throw Error('no media');
    const temp = path.join(dir,k+'.part');
    try {
      const headers = { 'User-Agent':'Mozilla/5.0', 'Accept-Encoding':'identity' };
      if (url.includes('126.net')) headers.Referer = 'https://music.163.com/';
      const r = await mediaFetch(url,{headers,signal:controller.signal});
      const mime = (r.headers.get('content-type') || '').split(';')[0].toLowerCase();
      const length = Number(r.headers.get('content-length'));
      if (r.status !== 200 || !r.body || r.headers.has('content-range') || length > limit ||
          !/^(audio\/|application\/octet-stream)/.test(mime) || /no-store/i.test(r.headers.get('cache-control'))) throw Error('not cacheable');
      let size = 0;
      await pipeline(r.body, async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > Math.min(limit,256*1048576)) throw Error('too large');
          yield chunk;
        }
      }, fs.createWriteStream(temp,{mode:0o600}));
      if (!size || (length && length !== size)) throw Error('truncated');
      const ext = Object.keys(types).find(x=>mime.includes(x)) || (mime.includes('mp4') ? 'm4a' : 'mp3');
      const file = path.join(dir,k+'.'+ext);
      fs.renameSync(temp,file);
      entries.set(k,{file,size,mime:types[ext],at:Date.now(),readers:0}); bytes += size;
      failed.delete(k); evict();
    } finally {
      controller.abort(); fs.rmSync(temp,{force:true});
    }
  }
  function start(t) {
    const k = key(t);
    if (jobs.has(k)) return jobs.get(k);
    const controller = new AbortController();
    const url = Promise.resolve().then(()=>resolve(t));
    const done = url.then(u=>download(k,u,controller)).catch(()=>{ failed.set(k,Date.now()+30000); })
      .finally(()=>{ jobs.delete(k); setImmediate(warm); });
    const job = {url,done,controller}; jobs.set(k,job); return job;
  }
  let stopped=false;
  function pendingTracks(){
    const pending = getQueue().slice(0,ahead+1).filter(t=>t.source!=='local');
    if(pending.length && pending.length<=ahead)pending.push(...upcoming().slice(0,ahead+1-pending.length));
    return pending;
  }
  function warm() {
    if (stopped || !limit || jobs.size) return;
    const pending = pendingTracks();
    let reserved = 0;
    for (const t of pending) {
      if(t.source==='local')continue;
      const k = key(t), e = lookup(k);
      if (e) { reserved += e.size; continue; }
      if (reserved >= limit || failed.get(k)>Date.now()) continue;
      start(t); break;
    }
  }
  const timer=setInterval(()=>{ for (const [k,until] of failed) if (until <= Date.now()) failed.delete(k); warm(); },10000).unref();
  setImmediate(warm);
  async function serve(req,res,t,proxy) {
    const k = key(t);
    let e = lookup(k);
    if (!e) {
      const job = limit && !failed.has(k) && getQueue().slice(0,ahead+1).some(x=>key(x)===k) ? start(t) : null;
      if (job) await Promise.race([job.done,new Promise(r=>setTimeout(r,1200))]);
      e = lookup(k);
      if (!e) return proxy(await (job ? job.url : resolve(t)));
    }
    let start = 0, end = e.size-1;
    const range = req.headers.range;
    const h = {'Content-Type':e.mime,'Accept-Ranges':'bytes','Cache-Control':'no-store','X-Jukebox-Cache':'HIT'};
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end,Number(m[2])); }
      else if (m && m[2]) start = Math.max(0,e.size-Number(m[2]));
      else start = e.size;
      if (start>end) { res.writeHead(416,{'Content-Range':'bytes */'+e.size}); return res.end(); }
      h['Content-Range'] = `bytes ${start}-${end}/${e.size}`;
    }
    e.at = Date.now(); h['Content-Length'] = end-start+1;
    res.writeHead(range ? 206 : 200,h);
    if (req.method === 'HEAD') return res.end();
    e.readers++;
    try { await pipeline(fs.createReadStream(e.file,{start,end}),res); }
    finally { e.readers--; evict(); }
  }
  function close() {
    stopped = true;
    clearInterval(timer);
    for (const job of jobs.values()) job.controller.abort();
  }
  return {serve,warm,close,has:t=>!!lookup(key(t)),status:()=>({limit,bytes,files:entries.size,ahead,tracks:getQueue().slice(0,ahead+1).map(t=>({uid:t.uid,ready:t.source==='local'||!!lookup(key(t)),loading:jobs.has(key(t))}))})};
};
