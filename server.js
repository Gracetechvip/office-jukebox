'use strict';
/*
 * 云音乐点歌服务（零依赖，纯 Node 内置模块）
 *
 * 页面：  /order 点歌   /play 播放   /login 扫码登录
 * 音源：  网易云（NeteaseCloudMusicApi）、QQ 音乐（Suxiaoqinx/QQMusicapi），可同时开
 *
 * 环境变量：
 *   PORT              端口，默认 3303
 *   MUSIC_SOURCES     启用的音源，逗号分隔，默认 "netease"；例 "netease,qq"
 *   DATA_DIR          数据目录，默认 ./data
 *   NETEASE_URL       网易云 API，默认 http://netease:3300
 *   NETEASE_COOKIE    （可选）MUSIC_U=...；也可用 /login 扫码写入
 *   NETEASE_LEVEL     网易云音质 standard|higher|exhigh|lossless|hires，默认 exhigh
 *   QQ_URL            QQ 音乐 API，默认 http://qq:3301
 *   QQ_TYPE           QQ 音质 M500|M800|F000|...，默认 M500
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const PORT = parseInt(process.env.PORT || '3303', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const NETEASE_URL = (process.env.NETEASE_URL || 'http://netease:3300').replace(/\/+$/, '');
const NETEASE_LEVEL = process.env.NETEASE_LEVEL || 'exhigh';
const QQ_URL = (process.env.QQ_URL || 'http://qq:3301').replace(/\/+$/, '');
const QQ_TYPE = process.env.QQ_TYPE || 'M500';

const SOURCES = (process.env.MUSIC_SOURCES ?? 'netease')
  .split(',').map((s) => s.trim().toLowerCase()).filter(s=>['qq','netease'].includes(s));
SOURCES.push('local');

fs.mkdirSync(DATA_DIR, { recursive: true });
const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
const COOKIE_FILE = path.join(DATA_DIR, 'netease-cookie.txt');

const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(DATA_DIR,'jukebox.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS player_devices(token TEXT PRIMARY KEY, expires INTEGER NOT NULL)`);
const auth = require('./src/auth')({db,json,readBody});
const branding=require('./src/branding')({db,dataDir:DATA_DIR,json,auth,readBody});
const archiveRoot=process.env.ARCHIVE_ROOT||'/downloads';
const library = require('./src/library')({db,json,readBody,root:process.env.MUSIC_ROOT||'/music',dataDir:DATA_DIR,archiveRoot,
  search:q=>multiSearch(q,SOURCES.filter(s=>s!=='local'))});
const archive=require('./src/archive')({db,root:archiveRoot,hosts:process.env.ARCHIVE_HOSTS||'',library,neteaseLevel:NETEASE_LEVEL});
let pair=null,command=null;
// Guests may request a save without an admin session, but only at a small,
// per-address rate. Authenticated admins are not limited here.
const guestArchive=new Map();
function guestArchiveAllowed(req){
  const ip=req.socket?.remoteAddress||'local',now=Date.now();
  if(guestArchive.size>4096)for(const [k,v] of guestArchive)if(v.reset<=now)guestArchive.delete(k);
  let r=guestArchive.get(ip);
  if(!r||r.reset<=now){r={count:0,reset:now+60000};guestArchive.set(ip,r);}
  return ++r.count<=30;
}
function digest(s){return crypto.createHash('sha256').update(s).digest('hex');}
function paired(req){
  const m=/(?:^|;\s*)jukebox_device=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'');
  return m && db.prepare('SELECT 1 FROM player_devices WHERE token=? AND expires>?').get(digest(m[1]),Date.now());
}
function authorizeDevice(req,res,body){
  if(paired(req))return true;
  if(!pair || Date.now()>=pair.until || !body.pairCode || pair.attempts++>=8 || String(body.pairCode)!==pair.code)return false;
  pair=null;
  const token=crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM player_devices WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO player_devices VALUES (?,?)').run(digest(token),Date.now()+90*86400000);
  res.setHeader('Set-Cookie',`jukebox_device=${token}; Path=/api/; SameSite=Strict; HttpOnly; Max-Age=7776000${req.socket.encrypted||process.env.AUTH_COOKIE_SECURE==='true'?'; Secure':''}`);
  return true;
}

// ---------- 播放端（同一时刻只允许一台设备真正播放）----------
const LEADER_TTL = 20000; // 20s 没心跳视为掉线
const leader = {
  id: null, name: '', lastSeen: 0,
  uid: null, position: 0, playing: false, duration: 0, lastReport: 0,
};
function leaderAlive() { return !!leader.id && (Date.now() - leader.lastSeen < LEADER_TTL); }
function isLeader(req) { return leaderAlive() && req.headers['x-player-id'] === leader.id && paired(req); }
function leaderSnapshot() {
  return {
    name: leader.name, uid: leader.uid,
    position: Math.round(leader.position || 0), playing: leaderAlive() && !!leader.playing,
    duration: leader.duration || 0, alive: leaderAlive(),
  };
}
function changed(){
  const head=scheduler.queue[0];
  if(leader.uid!==(head?.uid||null)){
    command=null;
    Object.assign(leader,{uid:head?.uid||null,position:0,duration:head?.duration||0,playing:false});
  }
  setImmediate(cache.warm);
}
// 缓冲时间不等于播放时间。只接受主播放端的结束事件或手动切歌。

// ---------- 网易云 ----------
let runtimeCookie = '';
try { runtimeCookie = fs.readFileSync(COOKIE_FILE, 'utf8').trim(); } catch (_) {}
const neteaseCookie = () => runtimeCookie || process.env.NETEASE_COOKIE || '';
archive.setCookie(neteaseCookie);

async function ne(pathAndQuery, opt) {
  const cookie = neteaseCookie();
  let url = `${NETEASE_URL}${pathAndQuery}`;
  if (cookie) url += (url.includes('?') ? '&' : '?') + 'cookie=' + encodeURIComponent(cookie);
  const r = await fetch(url, {signal:AbortSignal.timeout(10000), ...opt});
  if (!r.ok) throw new Error('Netease API HTTP ' + r.status);
  return r.json();
}

// ---------- QQ 音乐 ----------
async function qq(pathAndQuery, opt) {
  const r = await fetch(`${QQ_URL}${pathAndQuery}`, {signal:AbortSignal.timeout(pathAndQuery==='/login/status'?1500:10000), ...opt});
  if (!r.ok) throw new Error('QQ API HTTP ' + r.status);
  return r.json();
}
const qqPost = (p, body) => qq(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

// 把 QQ 各种返回结构里"像歌曲的对象"统统捞出来（不同接口层级不一样，这样最稳）
function extractSongs(root) {
  const out = [], seen = new Set();
  const artist = (o) => {
    const s = o.singer || o.ar;
    if (Array.isArray(s)) return s.map((x) => (x && (x.name || x.title)) || '').filter(Boolean).join(' / ');
    if (typeof s === 'string') return s;
    return '';
  };
  const album = (o) => { const a = o.album || o.al; return (a && typeof a === 'object') ? (a.name || a.title || '') : ''; };
  const cover = (o) => {
    const a = o.album || o.al;
    if (a && typeof a === 'object') {
      if (a.picUrl) return a.picUrl;
      if (a.mid) return `https://y.gtimg.cn/music/photo_new/T002R300x300M000${a.mid}.jpg`;
    }
    return '';
  };
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    const mid = n.mid || n.songmid;
    const hasSinger = Array.isArray(n.singer) || Array.isArray(n.ar) || typeof n.singer === 'string';
    if (mid && hasSinger && (n.name || n.title || n.songname)) {
      const key = String(mid);
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ id: key, title: n.name || n.title || n.songname, artist: artist(n), album: album(n), duration: Number(n.interval || n.duration || 0), cover: cover(n) });
      }
    }
    for (const k in n) { if (n[k] && typeof n[k] === 'object') walk(n[k]); }
  })(root);
  return out.slice(0, 30);
}

// ---------- 统一搜索 ----------
async function searchNetease(q) {
  const data = await ne(`/cloudsearch?keywords=${encodeURIComponent(q)}&type=1&limit=30&offset=0`);
  const songs = (((data.result || {}).songs) || []);
  return songs.map((s) => ({
    id: String(s.id), title: s.name,
    artist: (s.ar || []).map((a) => a.name).join(' / '),
    album: (s.al || {}).name || '',
    duration: Math.round((s.dt || 0) / 1000),
    cover: (s.al || {}).picUrl || '',
    fee: s.fee,
  }));
}
async function searchQQ(q) {
  let data = await qqPost('/search/byType', { keyword: q, type: 0, num: 30, page: 1 });
  let songs = extractSongs(data);
  if (!songs.length) { data = await qqPost('/search/general', { keyword: q, page: 1, num: 30 }); songs = extractSongs(data); }
  if (!songs.length) { data = await qq('/search/quick?keyword=' + encodeURIComponent(q)); songs = extractSongs(data); }
  return songs;
}

// ---------- 统一取流 ----------
async function streamUrlNetease(id) {
  let data = await ne(`/song/url/v1?id=${encodeURIComponent(id)}&level=${encodeURIComponent(NETEASE_LEVEL)}`);
  let item = ((data.data || [])[0]) || {};
  if (!item.url) { data = await ne(`/song/url/v1?id=${encodeURIComponent(id)}&level=standard`); item = ((data.data || [])[0]) || {}; }
  return item.url || '';
}
async function streamUrlQQ(id) {
  const data = await qq(`/song/urls?mids=${encodeURIComponent(id)}&type=${encodeURIComponent(QQ_TYPE)}`);
  const map = data.data || {};
  const item = map[id] || Object.values(map)[0] || {};
  if (item.url) return item.url;
  if (item.error) throw new Error(item.error);
  return '';
}

const ENGINES = {
  local: {search:q=>library.list(q)},
  netease: { search: searchNetease, stream: streamUrlNetease },
  qq: { search: searchQQ, stream: streamUrlQQ },
};
function engine(name) {
  const src = String(name || SOURCES[0] || 'netease').toLowerCase();
  return SOURCES.includes(src) && Object.hasOwn(ENGINES,src) ? ENGINES[src] : null;
}
async function multiSearch(q,names){
  const results=await Promise.allSettled(names.map(async source=>(await engine(source).search(q)).map(t=>({...t,source}))));
  return results.flatMap(r=>r.status==='fulfilled'?r.value:[]);
}
const scheduler=require('./src/scheduler')({db,legacyFile:QUEUE_FILE,onChange:changed,
  available:t=>{try{const local=t.source==='local'?null:archive.linkFor(t);return (local?library.available(local.id):t.source==='local'&&library.available(t.id))||(t.source!=='local'&&cache.has(t));}catch{return t.source==='local'&&library.available(t.id)}}});
const cache = require('./src/audio-cache')(path.join(DATA_DIR,'cache'),{netease:NETEASE_LEVEL,qq:QQ_TYPE},
  t => engine(t.source)?.stream(t.id), () => scheduler.queue,()=>scheduler.settings.enabled?scheduler.bag:[]);
const office=require('./src/office')({db,scheduler});
scheduler.retry();
const retryTimer=setInterval(()=>{try{scheduler.retry();}catch(e){console.error('调度重试失败',e.code);}},5000).unref();
function songInput(b){
  const source=String(b?.source||SOURCES[0]).toLowerCase(), id=String(b?.id??'');
  if(!engine(source)||!/^[\w.-]{1,128}$/.test(id))return null;
  if(source==='local')return library.find(id);
  const clean=k=>String(b[k]||'').trim().slice(0,200);
  const t={id,source,title:clean('title')||'未知曲目',artist:clean('artist'),album:clean('album'),
    duration:Math.min(86400,Math.max(0,Number(b.duration)||0)),cover:validCover(b.cover)?b.cover:''};
  const local=archive.linkFor(t);
  return local&&local.archived&&archive.settings().settings.preferLocal&&library.available(local.id)?{...t,localId:local.id}:t;
}
function validCover(s){
  if(typeof s!=='string'||s.length>1500)return false;
  try{const u=new URL(s);return /^https?:$/.test(u.protocol)&&!u.username&&!u.password&&!u.port&&/(^|\.)(music\.126\.net|gtimg\.cn|gtimg\.com)$/.test(u.hostname);}catch{return false;}
}
async function adminAction(req,res){
  const b=await readBody(req),user=auth.user(req);
  if(!user)return json(res,401,{error:'请重新登录'});
  const a=b.action;
  if(['configure','revoke','office'].includes(a)&&user.role!=='owner')return json(res,403,{error:'需要超级管理员权限'});
  switch(a){
    case 'pair':
      pair={code:String(crypto.randomInt(100000,1000000)),until:Date.now()+300000,attempts:0};
      return json(res,200,{ok:true,code:pair.code});
    case 'revoke':
      db.exec('DELETE FROM player_devices');pair=null;command=null;leader.id=null;leader.playing=false;break;
    case 'pause':case 'resume':
      if(!leaderAlive())return json(res,409,{error:'主播放端未连接'});
      command=a;break;
    case 'configure':scheduler.configure(b);break;
    case 'office':
      office.configure(b.settings);break;
    case 'save':case 'add':{
      const song=songInput(b.song);if(!song)return json(res,400,{error:'歌曲不存在或已移除'});
      const changed=scheduler[a](song);
      if(a==='save'&&changed)archive.playlist(null,song);
      break;
    }
    case 'drop':scheduler.drop(b.song?.source,b.song?.id);break;
    case 'next':scheduler.next(b.expectUid||scheduler.queue[0]?.uid,'skipped');break;
    case 'prev':case 'clear':case 'shuffle':scheduler[a]();break;
    case 'jump':case 'move':case 'remove':
      if(b.uid&&b.uid!==scheduler.queue[b.index]?.uid)return json(res,409,{error:'队列已更新，请重试'});
      if(!scheduler[a](b.index))return json(res,400,{error:'无效的队列位置'});break;
    default:return json(res,400,{error:'不支持该操作'});
  }
  return json(res,200,{ok:true});
}

// ---------- HTTP 工具 ----------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req,limit=1e6) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.setEncoding('utf8');
    let oversized=false;
    req.on('data', c=>{if(oversized)return;d+=c;if(d.length>limit){oversized=true;d='';reject(Object.assign(Error('请求过大'),{status:413}));}});
    req.on('end', () => { if (!d) return resolve({}); try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(res, fp) {
  fs.readFile(fp, (e, b) => {
    if (e) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(fp.endsWith('.html')?branding.html(b.toString('utf8'),fp.includes(path.sep+'admin'+path.sep)?'/admin':'/'+path.basename(fp,'.html')):b);
  });
}
const mediaFetch=require('./src/media-fetch');
async function proxyMedia(req,res,target,isStream){
  if(res.destroyed)return;
  const controller=new AbortController();
  const disconnect=()=>controller.abort();
  res.once('close',disconnect);
  try{await forwardMedia(req,res,target,isStream,controller.signal);}
  finally{res.off('close',disconnect);controller.abort();}
}
async function forwardMedia(req, res, target, isStream, signal) {
  const headers = { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding':'identity' };
  if (isStream && req.headers.range) headers.Range = req.headers.range;
  if (target.includes('music.163.com') || target.includes('126.net')) headers.Referer = 'https://music.163.com/';
  const r = await mediaFetch(target, { headers, redirect: 'follow', signal, method:req.method==='HEAD'?'HEAD':'GET' });
  const out = {
    'Content-Type': r.headers.get('content-type') || (isStream ? 'audio/mpeg' : 'image/jpeg'),
    'Cache-Control': isStream ? 'no-store' : 'public, max-age=86400',
    'Access-Control-Allow-Origin': '*',
  };
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    const v = r.headers.get(h);
    if (v) out[h.replace(/(^|-)\w/g, (m) => m.toUpperCase())] = v;
  }
  res.writeHead(r.status, out);
  if (!r.body) return res.end();
  return require('node:stream/promises').pipeline(Readable.fromWeb(r.body),res);
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  try {
    const u=new URL(req.url,'http://localhost');
    const p=u.pathname;
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    if(req.headers['sec-fetch-site']==='cross-site' && p.startsWith('/api/'))return json(res,403,{error:'禁止跨站调用'});
    if(!['GET','HEAD'].includes(req.method)){
      if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host)return json(res,403,{error:'来源不匹配'});
      if(p!=='/api/player/release'&&!/^application\/json\b/i.test(req.headers['content-type']||''))return json(res,415,{error:'需要 JSON 请求'});
    }
    if(await branding.handle(req,res,u))return;
    if(p==='/default-logo.png')return serveStatic(res,path.join(PUBLIC_DIR,'defaults','logo.png'));
    if(p==='/default-cover.jpg')return serveStatic(res,path.join(PUBLIC_DIR,'cover.jpg'));
    if(p.startsWith('/admin/assets/') && /^\/admin\/assets\/[\w.-]+\.(js|css)$/.test(p))return serveStatic(res,path.join(__dirname,'admin',path.basename(p)));
    if(p==='/admin'||p.startsWith('/admin/'))return serveStatic(res,path.join(__dirname,'admin','index.html'));
    if (p === '/' || p === '/order') return serveStatic(res, path.join(PUBLIC_DIR, 'order.html'));
    if (p === '/play') return serveStatic(res, path.join(PUBLIC_DIR, 'play.html'));
    if(await auth.handle(req,res,p))return;
    const user=auth.user(req);
    const owner=user?.role==='owner';
    if (p === '/login'||p==='/login.html') {
      if(!user){res.writeHead(302,{Location:'/admin/login'});return res.end();}
      if(!owner)return json(res,403,{error:'音源管理仅超级管理员可用'});
      return serveStatic(res,path.join(PUBLIC_DIR,'login.html'));
    }
    if(/^\/api\/(qq|netease)\//.test(p)&&!owner)return json(res,403,{error:'音源管理仅超级管理员可用'});
    if(p.startsWith('/api/admin/')){
      if(!user)return json(res,401,{error:'请先登录后台'});
      if(p==='/api/admin/archive'){
        if(!owner)return json(res,403,{error:'归档管理仅超级管理员可用'});
        if(req.method==='GET')return json(res,200,{...archive.snapshot(),hostDir:process.env.ARCHIVE_HOST_DIR||''});
        if(req.method==='POST'){
          const body=await readBody(req);
          if(auth.user(req)?.role!=='owner')return json(res,403,{error:'归档管理仅超级管理员可用'});
          const result=await archive.adminAction(body);
          return json(res,result.ok?200:result.status||400,result);
        }
        return json(res,405,{error:'不支持该请求方式'});
      }
    if(p==='/api/admin/state')return json(res,200,{
        office:owner?office.settings():undefined,
        queue:scheduler.queue,history:scheduler.history,playlist:scheduler.playlist,settings:scheduler.settings,
        deferred:scheduler.deferred,bag:scheduler.bag,cache:cache.status(),player:leaderSnapshot(),
        localTotal:db.prepare('SELECT COUNT(*) AS n FROM music_library').get().n});
      if(p==='/api/admin/action'&&req.method==='POST')return await adminAction(req,res);
    }
    if(p==='/api/archive/request'&&req.method==='POST'&&!user&&!guestArchiveAllowed(req))return json(res,429,{error:'保存申请过于频繁，请稍后再试'});
    if((p==='/api/archive/status'||p==='/api/archive/request')&&await archive.handle(req,res,u,user,readBody,json))return;
    if(p==='/api/archive/status'||p==='/api/archive/request')return json(res,405,{error:'不支持该请求方式'});
    if((p.startsWith('/api/stream/')||p.startsWith('/api/library/audio/'))&&!paired(req)&&!user)return json(res,403,{error:'需要播放端配对'});
    if((p.startsWith('/api/admin/library')||p.startsWith('/api/library/'))&&await library.handle(req,res,p,user))return;
    const queue=scheduler.queue;

    if (p === '/api/cache') return json(res,200,cache.status());
    if (p === '/api/health') {
      const st = { ok: true, sources: SOURCES, queue: queue.length, neteaseLoggedIn: owner && !!neteaseCookie() };
      st.player = leaderSnapshot();
      if (owner && SOURCES.includes('qq')) {
        try { const s = await qq('/login/status'); st.qqLoggedIn = !!(s.data && s.data.loggedIn); } catch (_) { st.qqLoggedIn = false; }
      }
      return json(res, 200, st);
    }

    if (p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      const src = (u.searchParams.get('source') || '').toLowerCase();
      if(src==='all')return json(res,200,{source:src,songs:await multiSearch(q,q?SOURCES:['local'])});
      if (!q && src!=='local') return json(res, 200, { songs: [] });
      const eng = engine(src);
      if (!eng) return json(res, 400, { error: 'unsupported source: ' + src });
      const songs = await eng.search(q);
      return json(res, 200, { source: src || SOURCES[0], songs:songs.map(t=>({...t,source:src||SOURCES[0]})) });
    }

    // ---- 网易云登录 ----
    if (p === '/api/netease/qr') {
      const keyResp = await ne('/login/qr/key?timestamp=' + Date.now());
      const key = ((keyResp.data || {}).unikey) || '';
      const qrResp = await ne(`/login/qr/create?key=${encodeURIComponent(key)}&qrimg=true&timestamp=${Date.now()}`);
      return json(res, 200, { key, qrimg: ((qrResp.data || {}).qrimg) || '', qrurl: ((qrResp.data || {}).qrurl) || '' });
    }
    if (p === '/api/netease/qrcheck') {
      const key = u.searchParams.get('key') || '';
      const r = await ne(`/login/qr/check?key=${encodeURIComponent(key)}&timestamp=${Date.now()}`);
      if (r.code === 803) {
        const cookie = r.cookie || '';
        if (!cookie)return json(res,502,{error:'未获得登录凭证'});
        fs.writeFileSync(COOKIE_FILE,cookie,{mode:0o600});runtimeCookie=cookie;
        return json(res, 200, { code: 803, message: '登录成功', loggedIn: true });
      }
      return json(res, 200, { code: r.code, message: r.message || '', loggedIn: !!neteaseCookie() });
    }
    if (p === '/api/netease/cookie' && req.method === 'POST') {
      const b = await readBody(req); const c = (b.cookie || '').trim();
      if (!c) return json(res, 400, { error: 'empty cookie' });
      fs.writeFileSync(COOKIE_FILE,c,{mode:0o600});runtimeCookie=c;
      return json(res, 200, { ok: true });
    }

    // ---- QQ 登录（代理给 QQ API 服务，凭证由它自己持久化）----
    if (p === '/api/qq/qr') {
      const r = await qqPost('/login/qrcode', { type: 'qq' });
      const d = r.data || {};
      return json(res, 200, { key: d.identifier || '', qrimg: d.data ? ('data:image/png;base64,' + d.data) : '' });
    }
    if (p === '/api/qq/qrcheck') {
      const key = u.searchParams.get('key') || '';
      const r = await qqPost('/login/checkQrcode', { identifier: key, type: 'qq' });
      const event = ((r.data || {}).event) || '';
      const code = event === 'DONE' ? 803 : (event === 'SCAN' || event === 'CONF') ? 802 : event === 'REFUSE' ? 800 : 801;
      return json(res, 200, { code, event, message: event });
    }
    if (p === '/api/qq/status') {
      const r = await qq('/login/status');
      return json(res, 200, { loggedIn: !!(r.data && r.data.loggedIn), musicid: (r.data || {}).musicid || null });
    }

    // ---- 队列 ----
    // ---- 播放端管理 ----
    if (p === '/api/player' && req.method === 'GET') {
      return json(res, 200, { leader: leaderSnapshot(), head: queue[0] || null, queueLength: queue.length });
    }
    if (p === '/api/player/claim' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      if(!authorizeDevice(req,res,b))return json(res,403,{error:'请输入后台生成的有效配对码'});
      if (leaderAlive() && !b.force) {
        return json(res, 409, { error: 'LEADER_EXISTS', leader: leaderSnapshot() });
      }
      command=null;
      leader.id = crypto.randomBytes(24).toString('hex');
      leader.name = String(b.name || '播放端').slice(0, 40);
      leader.lastSeen = Date.now();
      const h = queue[0] || null;
      leader.uid = h ? h.uid : null;
      leader.position = Number(b.position) || 0;
      leader.playing = !!b.playing;
      leader.duration = h ? (Number(h.duration) || 0) : 0;
      leader.lastReport = Date.now();
      return json(res, 200, { ok: true, id: leader.id, leader: leaderSnapshot(), head: h });
    }
    if (p === '/api/player/heartbeat' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      if (!leader.id || b.id !== leader.id || !paired(req)) {
        return json(res, 409, { error: 'NOT_LEADER', leader: leaderSnapshot() });
      }
      leader.lastSeen = Date.now();
      if(!b.uid || scheduler.queue[0]?.uid!==b.uid)return json(res,200,{ok:true,head:scheduler.queue[0]||null,leader:leaderSnapshot()});
      leader.lastReport = Date.now();
      leader.position = Math.max(0, Number(b.position) || 0);
      leader.playing = !!b.playing;
      leader.duration = Number(b.duration) || leader.duration || 0;
      if (b.uid) leader.uid = String(b.uid);
      if(leader.playing){
        scheduler.started(b.uid);
        await archive.started(b.uid,{position:leader.position,duration:leader.duration}).catch(e=>console.error('[archive] listening update failed',e.code||e.name));
      }
      const pending=command;command=null;
      return json(res, 200, { ok: true, head: scheduler.queue[0] || null, leader: leaderSnapshot(),command:pending });
    }
    if (p === '/api/player/release' && req.method === 'POST') {
      const b = await readBody(req).catch(() => ({}));
      if (b.id && b.id === leader.id) { leader.id = null; leader.name = ''; leader.playing = false; }
      return json(res, 200, { ok: true });
    }

    if(p==='/api/queue'&&req.method==='GET')return json(res,200,{queue,deferred:scheduler.deferred});
    if(p==='/api/playlist'&&req.method==='GET')return json(res,200,{songs:scheduler.playlist,enabled:scheduler.settings.enabled});
    if(['/api/queue/add','/api/playlist/add'].includes(p)&&req.method==='POST'){
      const song=songInput(await readBody(req));
      if(!song)return json(res,400,{error:'无效歌曲'});
      if(p==='/api/playlist/add'){
        if(scheduler.playlist.length>=2000)return json(res,429,{error:'歌单已满'});
        const added=scheduler.save(song);if(added)archive.playlist(null,song);
        return json(res,200,{ok:true,added});
      }
      if(scheduler.queue.length+scheduler.deferred.length>=1000)return json(res,429,{error:'队列已满'});
      const item=office.add(req,res,song);
      return json(res,200,{ok:true,item,position:scheduler.queue.findIndex(t=>t.uid===item.uid)});
    }
    if(p.startsWith('/api/queue/')&&req.method==='POST'){
      const b=await readBody(req);
      if(!isLeader(req))return json(res,409,{error:'NOT_LEADER'});
      const action=p.slice('/api/queue/'.length);
      let done;
      if(action==='next')done=scheduler.next(b.expectUid,b.reason==='skip'?'skipped':'ended');
      else if(action==='failed')done=scheduler.failed(b.expectUid);
      else if(['remove','jump','prev'].includes(action))done=scheduler[action](b.index);
      else return json(res,403,{error:'请通过管理后台操作'});
      return json(res,200,{ok:true,skipped:!done,queue:scheduler.queue});
    }

    // ---- 音频流 ----
    if (p.startsWith('/api/stream/')) {
      const id = decodeURIComponent(p.slice('/api/stream/'.length));
      const src = (u.searchParams.get('source') || SOURCES[0] || 'netease').toLowerCase();
      const eng = engine(src);
      if (!eng) return json(res, 400, { error: 'unsupported source' });
      if(src==='local')return await library.handle(req,res,'/api/library/audio/'+encodeURIComponent(id),user);
      const local=src!=='local'&&archive.settings().settings.preferLocal&&archive.linkFor({source:src,id});
      if(local&&library.available(local.id))return await library.handle(req,res,'/api/library/audio/'+local.id,user);
      try {
        return await cache.serve(req,res,{source:src,id},target=>{
          if (!target) return json(res,404,{error:'NO_URL'});
          return proxyMedia(req,res,target,true);
        });
      } catch {
        if (res.headersSent || res.destroyed) return res.destroy();
        return json(res,503,{error:'STREAM_UNAVAILABLE'});
      }
    }
    // ---- 封面（http(s) 直连时代理）----
    if (p.startsWith('/api/cover/')) {
      const id = decodeURIComponent(p.slice('/api/cover/'.length));
      if (validCover(id)) return await proxyMedia(req, res, id, false);
      res.writeHead(404); return res.end();
    }

    // ---- 二维码页 ----
    if (p === '/qr') {
      const lan = new URL('/order',`http://${req.headers.host}`).href;
      const html = `<!doctype html><meta charset=utf-8><title>点歌二维码</title>
<style>body{font-family:system-ui;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;background:#111;color:#eee}
img{width:min(70vw,420px);background:#fff;padding:16px;border-radius:12px}
code{background:#222;padding:4px 8px;border-radius:6px}</style>
<h2>扫码点歌</h2>
<img src="https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(lan)}" alt="QR">
<p><code>${lan}</code></p>
<p style="color:#888;font-size:13px">需联网生成；内网可用 qrencode 离线生成</p>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if(/^\/(vendor\/)?[\w-]+\.(css|js|jpg|png|svg|ico)$/.test(p)) return serveStatic(res,path.join(PUBLIC_DIR,p));
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    if (res.headersSent || res.destroyed) return res.destroy();
    if(e.publicMessage&&Number.isInteger(e.status)&&e.status>=400&&e.status<=499)return json(res,e.status,{error:e.publicMessage});
    if(e instanceof SyntaxError||e instanceof TypeError&&e.code==='ERR_INVALID_URL')return json(res,400,{error:'请求格式错误'});
    console.error('[error]', e.stack||e.code||e.name);
    return json(res, 500, { error:'服务请求失败，请检查音源或服务器日志' });
  }
});

archive.setScheduler(()=>scheduler.queue[0],songInput);
if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_tasks'").get())archive.setExisting();
server.once('close',async()=>{clearInterval(retryTimer);cache.close();try{await archive.close();}finally{db.close();}});
module.exports = server;
if (require.main === module) server.listen(PORT, '0.0.0.0', () => {
  console.log(`[jukebox] listening :${PORT}  sources=${SOURCES.join(',')}`);
  if (SOURCES.includes('netease')) console.log(`[jukebox] netease=${NETEASE_URL} login=${neteaseCookie() ? 'yes' : 'no'}`);
  if (SOURCES.includes('qq')) console.log(`[jukebox] qq=${QQ_URL} type=${QQ_TYPE}`);
  console.log('[jukebox] /order /play /login');
});
