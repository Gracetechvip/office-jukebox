'use strict';

const {randomBytes,createHash} = require('node:crypto');
const ranges = {intervalSec:[3600,'点歌间隔'], maxPending:[100,'待播上限'], cooldownMin:[1440,'同曲冷却时间']};
const track = song => JSON.stringify([song.source,String(song.id)]);

function reject(status,publicMessage) {
  throw Object.assign(new Error(publicMessage),{status,publicMessage});
}

function visitor(req,res) {
  let token = /(?:^|;\s*)jb_guest=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  if (!token) {
    token = randomBytes(24).toString('hex');
    const cookie = `jb_guest=${token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax` + (req.socket?.encrypted ? '; Secure' : '');
    const old = res.getHeader?.('Set-Cookie');
    res.setHeader('Set-Cookie',old ? [].concat(old,cookie) : cookie);
  }
  return createHash('sha256').update(token).digest('hex');
}

module.exports = function office({db,scheduler}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), intervalSec INTEGER NOT NULL,
      maxPending INTEGER NOT NULL, cooldownMin INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO office_settings VALUES(1,0,0,0);
    CREATE TABLE IF NOT EXISTS office_requests (
      uid TEXT PRIMARY KEY, guest TEXT, track TEXT NOT NULL, added INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS office_guest ON office_requests(guest,added);
    CREATE INDEX IF NOT EXISTS office_track ON office_requests(track,added);
  `);
  const read = db.prepare('SELECT intervalSec,maxPending,cooldownMin FROM office_settings');
  const save = db.prepare('UPDATE office_settings SET intervalSec=?,maxPending=?,cooldownMin=? WHERE id=1');
  const latest = db.prepare('SELECT max(added) AS at FROM office_requests WHERE track=?');
  const mine = db.prepare('SELECT uid,track,added FROM office_requests WHERE guest=? ORDER BY added DESC');
  const record = db.prepare('INSERT INTO office_requests VALUES(?,?,?,?)');
  const known = db.prepare('SELECT 1 FROM office_requests WHERE uid=?');
  const prune = db.prepare(`DELETE FROM office_requests WHERE added<=? AND NOT EXISTS (
    SELECT 1 FROM json_each(?) WHERE value=office_requests.added
  )`);

  function settings() { return {...read.get()}; }
  function configure(patch) {
    if (!patch || typeof patch!=='object' || Array.isArray(patch)) reject(400,'请提交点歌规则');
    const next = settings();
    for (const [name,value] of Object.entries(patch)) {
      if (!Object.hasOwn(ranges,name)) reject(400,'未知点歌规则');
      const [max,label] = ranges[name];
      if (!Number.isInteger(value) || value<0 || value>max) reject(400,`${label}须为 0 到 ${max} 之间的整数`);
      next[name] = value;
    }
    save.run(next.intervalSec,next.maxPending,next.cooldownMin);
    return next;
  }

  function add(req,res,song) {
    if (!song?.source || song.id==null || !String(song.id)) reject(400,'无效歌曲');
    const {intervalSec,maxPending,cooldownMin} = settings();
    if (!intervalSec && !maxPending && !cooldownMin) return scheduler.add(song);
    const guest = intervalSec || maxPending ? visitor(req,res) : null;
    const now = Date.now(), key = track(song);
    const rows = guest ? mine.all(guest) : [];
    if (intervalSec && rows.length) {
      const wait = rows[0].added + intervalSec*1000 - now;
      if (wait>0) reject(429,`点歌间隔未到，请在 ${Math.ceil(wait/1000)} 秒后再点歌。`);
    }
    if (maxPending && rows.length) {
      const ids = new Set(rows.map(r=>r.uid));
      // Retry replaces uid but preserves the original track and addedAt.
      const originals = new Set(rows.map(r=>r.added+':'+r.track));
      const pending = scheduler.queue.slice(1).concat(scheduler.deferred);
      const count = pending.filter(s=>!s.auto && (ids.has(s.uid) ||
        (originals.has(s.addedAt+':'+track(s)) && !known.get(s.uid)))).length;
      if (count>=maxPending) reject(429,`待播已达 ${maxPending} 首上限，请等一首开始播放后再点歌。`);
    }
    if (cooldownMin) {
      const last = latest.get(key).at;
      const wait = last + cooldownMin*60000 - now;
      if (last!==null && wait>0) reject(429,`这首歌刚被点过，请在 ${Math.ceil(wait/60000)} 分钟后再点。`);
    }
    // Retain old requests only while they can still return to pending.
    const live = scheduler.queue.concat(scheduler.deferred).map(s=>s.addedAt);
    db.exec('SAVEPOINT office_add');
    try {
      prune.run(now-86400000,JSON.stringify(live));
      const item = scheduler.add(song);
      record.run(item.uid,guest,key,item.addedAt);
      db.exec('RELEASE office_add');
      return item;
    } catch (error) {
      db.exec('ROLLBACK TO office_add; RELEASE office_add');
      throw error;
    }
  }
  return {settings,configure,add};
};
