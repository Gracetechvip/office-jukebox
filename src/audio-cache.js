'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const mediaFetch = require('./media-fetch');

const fault = code => Object.assign(Error(code),{code});
// Never expose provider messages, signed URLs or filesystem paths in status.
function failureLabel(err) {
  const code = err?.code || err?.cause?.code;
  const status = Number(err?.status || code);
  if (status === 429 || status === -460 || code === 'RISK') return '音源风控限流';
  if (code === 'LOGIN') return '音源需重新登录';
  if (code === 'OFFLINE') return '音源离线';
  if (code === 'TIMEOUT' || err?.name === 'TimeoutError') return '网络请求超时';
  if ([401,403].includes(status) || ['AUTH','NO_RIGHTS'].includes(code)) return '音源权限不足';
  if (['EPERM','EACCES','EROFS'].includes(code)) return '缓存目录无写入权限';
  if (['ENOENT','ENOTDIR','EEXIST'].includes(code)) return '缓存目录不可用';
  if (['ENOSPC','EDQUOT','CAPACITY'].includes(code)) return '缓存容量不足';
  if (code === 'NO_STORE') return '音源禁止存储';
  if (code === 'NO_URL' || status === 404) return '无可用播放地址';
  if (code === 'FORMAT') return '音频格式不支持缓存';
  if (code === 'SOURCE_BLOCKED') return '音源已暂停';
  return '网络或音源异常';
}

module.exports = function createCache(dir, quality, resolve, getQueue, upcoming=()=>[], options={}) {
  const { blocked=()=>'', enabled=()=>true, local=()=>false } = options;
  const isLocal = t => t.source==='local' || local(t);
  const limit = Math.max(0, Number(process.env.CACHE_MAX_MB ?? 2048)) * 1048576;
  const ahead = Math.min(5, Math.max(0, parseInt(process.env.PREFETCH_COUNT ?? '2', 10) || 0));
  const entries = new Map(), jobs = new Map(), failed = new Map();
  const types = { mp3:'audio/mpeg', flac:'audio/flac', ogg:'audio/ogg', m4a:'audio/mp4', wav:'audio/wav', aac:'audio/aac' };
  const key = t => createHash('sha256').update(JSON.stringify([t.source,quality[t.source],String(t.id)])).digest('hex');
  const versions = new Map();
  function remember(k,source,err,delay=30000) {
    failed.set(k,{source,label:failureLabel(err),until:Date.now()+delay});
  }
  let bytes = 0;
  function evict() {
    if (bytes <= limit) return;
    const pinned = new Map(pendingTracks().map(t=>[key(t),t.source]));
    const sorted = [...entries].sort(([a,x],[b,y]) => Number(pinned.has(a))-Number(pinned.has(b)) || x.at-y.at);
    for (const [k,e] of sorted) {
      if (bytes <= limit) break;
      if (e.readers) continue;
      try { fs.rmSync(e.file, {force:true}); } catch { continue; }
      entries.delete(k); bytes -= e.size;
      if (pinned.has(k)) remember(k,pinned.get(k),fault('CAPACITY'),300000);
    }
  }
  let storageFailure;
  function loadStorage() {
    fs.mkdirSync(dir, {recursive:true});
    for (const name of fs.readdirSync(dir)) {
      const [k,ext] = name.split('.');
      if (!/^[a-f0-9]{64}$/.test(k)) continue;
      const file = path.join(dir,name);
      if (/^[a-f0-9]{64}(?:\.[a-f0-9-]{36})?\.part$/.test(name)) { fs.rmSync(file,{force:true}); continue; }
      if (name !== k+'.'+ext) continue;
      if (!Object.hasOwn(types,ext)) continue;
      const st = fs.lstatSync(file);
      if (!st.isFile() || !st.size) continue;
      if (entries.has(k)) continue;
      entries.set(k,{file,size:st.size,at:st.mtimeMs,mime:types[ext],readers:0}); bytes += st.size;
    }
    evict();
  }
  function initStorage() {
    try { loadStorage(); storageFailure = null; }
    catch (err) { storageFailure = failureLabel(err); }
  }
  if (limit) initStorage();
  function lookup(k) {
    const e = entries.get(k);
    if (e && !fs.existsSync(e.file)) { entries.delete(k); bytes -= e.size; return; }
    return e;
  }
  async function download(k, url, controller, current) {
    if (!url) throw fault('NO_URL');
    // A reset may start the same key before its cancelled writer has closed.
    const temp = path.join(dir,k+'.'+randomUUID()+'.part');
    try {
      const headers = { 'User-Agent':'Mozilla/5.0', 'Accept-Encoding':'identity' };
      if (url.includes('126.net')) headers.Referer = 'https://music.163.com/';
      const r = await mediaFetch(url,{headers,signal:controller.signal});
      const mime = (r.headers.get('content-type') || '').split(';')[0].toLowerCase();
      const length = Number(r.headers.get('content-length'));
      if (r.status !== 200) throw fault(r.status);
      if (/no-store/i.test(r.headers.get('cache-control'))) throw fault('NO_STORE');
      if (length > Math.min(limit,256*1048576)) throw fault('CAPACITY');
      if (!r.body || r.headers.has('content-range') || !/^(audio\/|application\/octet-stream)/.test(mime)) throw fault('FORMAT');
      let size = 0;
      await pipeline(r.body, async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > Math.min(limit,256*1048576)) throw fault('CAPACITY');
          yield chunk;
        }
      }, fs.createWriteStream(temp,{mode:0o600}), {signal:controller.signal});
      if (!current()) return;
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
  function startJob(t) {
    const k = key(t);
    if (jobs.has(k)) return jobs.get(k);
    const controller = new AbortController();
    const job = {source:t.source,controller};
    const current = ()=>!stopped && jobs.get(k)===job && key(t)===k && !blocked(t.source) && enabled(t.source) && !isLocal(t);
    job.current = current;
    jobs.set(k,job);
    job.url = Promise.resolve().then(()=>{
      if (!current()) throw fault('SOURCE_BLOCKED');
      return resolve(t);
    });
    job.done = job.url.then(u=>current() && download(k,u,controller,current))
      .catch(err=>{ if (current()) remember(k,t.source,err); })
      .finally(()=>{ if (jobs.get(k)===job) jobs.delete(k); setImmediate(warm); });
    return job;
  }
  let stopped=false;
  function pendingTracks(){
    const pending = getQueue().slice(0,ahead+1).filter(t=>t.source!=='local');
    if(pending.length && pending.length<=ahead)pending.push(...upcoming().slice(0,ahead+1-pending.length));
    return pending;
  }
  function warm() {
    if (stopped || !limit || storageFailure) return;
    for (const [k,job] of jobs) if (!job.current()) {
      jobs.delete(k); job.controller.abort();
    }
    if (jobs.size) return;
    const pending = pendingTracks();
    let reserved = 0;
    for (const t of pending) {
      if(isLocal(t) || blocked(t.source) || !enabled(t.source))continue;
      const k = key(t), e = lookup(k);
      if (e) { reserved += e.size; continue; }
      if (reserved >= limit || failed.get(k)?.until>Date.now()) continue;
      startJob(t); break;
    }
  }
  const timer=setInterval(()=>{ for (const [k,f] of failed) if (f.until <= Date.now()) failed.delete(k); warm(); },10000).unref();
  setImmediate(warm);
  async function serve(req,res,t,proxy) {
    const k = key(t);
    let e = lookup(k);
    if (!e) {
      const version = versions.get(t.source);
      function check() {
        if (stopped || blocked(t.source) || versions.get(t.source)!==version || key(t)!==k) throw fault('SOURCE_BLOCKED');
      }
      check();
      const queued = getQueue().slice(0,ahead+1).some(x=>key(x)===k);
      const job = limit && !storageFailure && queued && enabled(t.source) && !isLocal(t) && !failed.has(k) ? startJob(t) : null;
      if (job) {
        let timeout;
        try { await Promise.race([job.done,new Promise(r=>{timeout=setTimeout(r,1200);})]); }
        finally { clearTimeout(timeout); }
      }
      e = lookup(k);
      if (!e) {
        check();
        let url;
        try { url = await (job ? job.url : resolve(t)); }
        catch (err) {
          if (!job && queued && versions.get(t.source)===version) remember(k,t.source,err);
          throw err;
        }
        check();
        if (!job && queued) {
          if (!url) remember(k,t.source,fault('NO_URL'));
          else if (!limit || !enabled(t.source)) failed.delete(k);
        }
        return proxy(url);
      }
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
  function reset(source) {
    if (storageFailure) initStorage();
    versions.set(source,(versions.get(source)||0)+1);
    for (const [k,f] of failed) if (f.source===source) failed.delete(k);
    for (const [k,job] of jobs) if (job.source===source) {
      jobs.delete(k); job.controller.abort();
    }
    warm();
  }
  function trackStatus(t) {
    const k = key(t);
    const row = (state,label)=>({uid:t.uid,state,label,ready:state==='local'||state==='ready',loading:state==='loading'});
    if (isLocal(t)) return row('local','本地可用');
    if (lookup(k)) return row('ready','已缓存');
    const reason = blocked(t.source);
    if (reason) return row('blocked',reason);
    if (failed.has(k)) return row('failed',failed.get(k).label);
    if (!limit || !enabled(t.source)) return row('disabled','缓存已关闭');
    if (storageFailure) return row('failed',storageFailure);
    if (jobs.has(k)) return row('loading','缓存中');
    return row('pending','等待缓存');
  }
  return {serve,warm,close,reset,has:t=>!!lookup(key(t)),status:()=>({limit,bytes,files:entries.size,ahead,tracks:getQueue().slice(0,ahead+1).map(trackStatus)})};
};
