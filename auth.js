'use strict';

const { randomBytes, timingSafeEqual, scrypt, createHash } = require('node:crypto');
const derive = require('node:util').promisify(scrypt);
const LIFETIME = 12 * 3600;
const COOKIE = 'jukebox_session';
const digest = value => createHash('sha256').update(value).digest('hex');
const salt = () => randomBytes(16).toString('hex');
const validRole = v => v === 'admin' || v === 'owner';
const publicUser = ({ id, account, role }) => ({ id, account, role });

class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function fail(status, message) { throw new AuthError(status, message); }
function validatePassword(value) {
  if (typeof value !== 'string' || value.trim().length < 8 || value.length > 128) {
    fail(400, '密码长度应为 8 至 128 位，不能只使用空格');
  }
}
function normalize(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{3,24}$/.test(value.trim())) {
    fail(400, '账号为 3 至 24 位，仅限英文字母、数字、点、下划线和短横线');
  }
  return value.trim().toLowerCase();
}

module.exports = function auth({ db, json, readBody }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_users (
      id INTEGER PRIMARY KEY, account TEXT NOT NULL UNIQUE COLLATE NOCASE,
      role TEXT NOT NULL CHECK(role IN ('owner','admin')),
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      salt TEXT NOT NULL, password_hash BLOB NOT NULL, last_login INTEGER
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS auth_sessions_expiry ON auth_sessions(expires);
    DELETE FROM auth_sessions WHERE expires <= unixepoch()*1000;
  `);
  const initialized = db.prepare('SELECT 1 FROM auth_users LIMIT 1');
  const byId = db.prepare('SELECT * FROM auth_users WHERE id=?');
  const byName = db.prepare('SELECT * FROM auth_users WHERE account=?');
  const findSession = db.prepare(`SELECT u.id,u.account,u.role FROM auth_users u
    JOIN auth_sessions s ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>? AND u.active=1`);
  const revoke = db.prepare('DELETE FROM auth_sessions WHERE user_id=?');
  const logout = db.prepare('DELETE FROM auth_sessions WHERE token_hash=?');
  const add = db.prepare('INSERT INTO auth_users(account,role,salt,password_hash) VALUES(?,?,?,?)');
  const owners = db.prepare("SELECT count(*) AS n FROM auth_users WHERE active=1 AND role='owner'");
  function atomic(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  // Rate-limit even unknown accounts. Use the socket peer rather than untrusted forwarding headers.
  const attempts = new Map();
  function checkLimit(req) {
    const now = Date.now(), ip = req.socket?.remoteAddress || 'local';
    if (attempts.size >= 4096) {
      for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
      if (!attempts.has(ip) && attempts.size >= 4096) fail(429, '登录请求过多，请稍后再试');
    }
    let rate = attempts.get(ip);
    if (!rate || rate.until <= now) {
      rate = { count: 0, until: now + 60000 };
      attempts.set(ip, rate);
    }
    if (++rate.count > 12) fail(429, '尝试次数过多，请 1 分钟后再试');
    return rate;
  }
  let running = 0;
  const dummySalt = salt();
  async function hash(password, s) {
    if (running >= 3) fail(429, '登录服务繁忙，请稍后再试');
    running++;
    try { return await derive(password, s, 32, { N:32768, r:8, p:3, maxmem:64*1024*1024 }); }
    finally { running--; }
  }
  function sessionKey(req) {
    const m = /(?:^|;\s*)jukebox_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
    return m ? digest(m[1]) : '';
  }
  function user(req) {
    const key = sessionKey(req);
    return key ? findSession.get(key, Date.now()) || null : null;
  }
  function authorize(req, ownerOnly=false) {
    const me = user(req);
    if (!me) fail(401, '请先登录管理后台');
    if (ownerOnly && me.role !== 'owner') fail(403, '仅超级管理员可管理用户');
    return me;
  }
  function cookie(req, res, value) {
    const secure = req.socket?.encrypted || process.env.AUTH_COOKIE_SECURE === 'true';
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${value ? LIFETIME : 0}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  }
  function start(req, res, id) {
    const token = randomBytes(32).toString('hex'), now = Date.now();
    logout.run(sessionKey(req));
    db.prepare('DELETE FROM auth_sessions WHERE expires<=?').run(now);
    db.prepare('INSERT INTO auth_sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(digest(token),id,now+LIFETIME*1000);
    db.prepare('UPDATE auth_users SET last_login=? WHERE id=?').run(now,id);
    cookie(req,res,token);
    return { ok:true, user:publicUser(byId.get(id)) };
  }

  async function route(req,res,path) {
    const method = req.method;
    const users = path === '/api/admin/users';
    const target = /^\/api\/admin\/users\/(\d+)$/.exec(path);
    if (method === 'GET' && path === '/api/auth/me') {
      return { setupRequired:!initialized.get(), user:user(req) };
    }
    if (method === 'POST' && path === '/api/auth/logout') {
      logout.run(sessionKey(req)); cookie(req,res,''); return {ok:true};
    }
    if (users || target) authorize(req,true);
    if (users && method === 'GET') {
      const rows = db.prepare('SELECT id,account,role,active,last_login AS lastLogin FROM auth_users ORDER BY id').all();
      return { users:rows.map(u => ({...u, active:!!u.active})) };
    }
    if (!['POST','PATCH'].includes(method)) fail(405,'不支持该请求方式');
    let body;
    try { body = await readBody(req); } catch { fail(400,'请求内容无效'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400,'请求内容无效');
    const { password, oldPassword } = body;
    const setup = path === '/api/auth/setup';
    if ((setup || users) && method === 'POST') {
      if (setup && initialized.get()) fail(409,'系统已完成初始化，请直接登录');
      const rate = checkLimit(req);
      const account = normalize(body.account), role = setup ? 'owner' : (body.role ?? 'admin');
      if (!validRole(role)) fail(400,'角色无效');
      validatePassword(password);
      const s = salt(), encoded = await hash(password,s);
      return atomic(() => {
        // Repeat checks after async scrypt: another request can finish setup or revoke the caller.
        if (setup && initialized.get()) fail(409,'系统已完成初始化，请直接登录');
        if (users) authorize(req,true);
        if (byName.get(account)) fail(409,'该账号已存在');
        const id = add.run(account,role,s,encoded).lastInsertRowid;
        rate.count--;
        return setup ? start(req,res,id) : {ok:true};
      });
    }
    if (method === 'POST' && path === '/api/auth/login') {
      const rate = checkLimit(req);
      const account = normalize(body.account);
      validatePassword(password);
      const before = byName.get(account);
      const encoded = await hash(password,before?.salt || dummySalt);
      return atomic(() => {
        const current = byName.get(account);
        if (!current?.active || current.salt !== before?.salt || !timingSafeEqual(encoded,current.password_hash)) {
          fail(401,'账号或密码错误，或账号已停用');
        }
        rate.count--;
        return start(req,res,current.id);
      });
    }
    if (method === 'POST' && path === '/api/auth/password') {
      const me = authorize(req), rate = checkLimit(req);
      validatePassword(password); validatePassword(oldPassword);
      const before = byId.get(me.id);
      if (!timingSafeEqual(await hash(oldPassword,before.salt),before.password_hash)) fail(403,'当前密码不正确');
      if (password===oldPassword) fail(400,'新密码不能和当前密码相同');
      const s = salt(), encoded = await hash(password,s);
      return atomic(() => {
        authorize(req);
        db.prepare('UPDATE auth_users SET salt=?,password_hash=? WHERE id=?').run(s,encoded,me.id);
        revoke.run(me.id);
        rate.count--;
        return start(req,res,me.id);
      });
    }
    if (target && method === 'PATCH') {
      const id = Number(target[1]);
      if (!Number.isSafeInteger(id) || !id) fail(400,'用户编号无效');
      if (authorize(req,true).id === id) fail(403,'不能更改自己的角色或状态，修改密码请前往我的账号');
      const keys = Object.keys(body);
      if (!keys.length || keys.some(k=>!['active','role','password'].includes(k))) fail(400,'请指定要修改的角色、状态或密码');
      if ('active' in body && typeof body.active !== 'boolean') fail(400,'启用状态无效');
      if ('role' in body && !validRole(body.role)) fail(400,'角色无效');
      let encoded,s;
      if ('password' in body) {
        validatePassword(password); s = salt(); encoded = await hash(password,s);
      }
      return atomic(() => {
        authorize(req,true);
        const current = byId.get(id);
        if (!current) fail(404,'该账号不存在');
        db.prepare('UPDATE auth_users SET role=?,active=?,salt=?,password_hash=? WHERE id=?')
          .run(body.role ?? current.role,Number(body.active ?? current.active),s ?? current.salt,encoded ?? current.password_hash,id);
        if (owners.get().n < 1) fail(409,'至少保留一名已启用的超级管理员');
        revoke.run(id);
        return {ok:true};
      });
    }
    fail(404,'接口不存在');
  }
  async function handle(req,res,path) {
    if (!path.startsWith('/api/auth/') && !/^\/api\/admin\/users(?:\/|$)/.test(path)) return false;
    try { json(res,200,await route(req,res,path)); }
    catch (err) {
      if (!(err instanceof AuthError)) throw err;
      if (err.status===429) res.setHeader('Retry-After','60');
      json(res,err.status,{error:err.message});
    }
    return true;
  }
  return {user,handle};
};
