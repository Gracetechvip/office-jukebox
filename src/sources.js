'use strict';

const qualities = {
  netease: ['standard','higher','exhigh','lossless','hires'],
  qq: ['M500','M800','F000']
};
const messages = {
  '-460': '音源触发风控（-460），已暂停自动请求，请稍后由管理员检测播放。',
  LOGIN: '音源登录已失效，请管理员重新登录后检测播放。',
  OFFLINE: '音源服务暂时离线，请稍后再试。',
  TIMEOUT: '音源请求超时，请稍后再试。',
  NO_URL: '该歌曲没有可用播放地址，请换一首。',
  NO_RIGHTS: '当前账号没有该歌曲的播放权限，请换一首。'
};
const hard = code => code === '-460' || code === 'LOGIN';
const transient = code => code === 'OFFLINE' || code === 'TIMEOUT';
const normalize = code => code === -460 ? '-460' :
  typeof code === 'string' && Object.hasOwn(messages,code) ? code : '';
const boolean = value => typeof value === 'boolean' ? value : null;
const config = ({enabled,cache,quality}) => ({enabled,cache,quality});
const reason = row => !row.enabled ? '该音源已停用。' :
  hard(row.code) || row.retryAt ? messages[row.code] : '';

function reject(status,code,publicMessage) {
  throw Object.assign(new Error(publicMessage),{status,code,publicMessage});
}

module.exports = function sources({db,names,quality={},onChange=()=>{}}) {
  const available = new Set(names);
  db.exec('CREATE TABLE IF NOT EXISTS source_state (source TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const read = db.prepare('SELECT state FROM source_state WHERE source=?');
  const write = db.prepare(`INSERT INTO source_state VALUES(?,?)
    ON CONFLICT(source) DO UPDATE SET state=excluded.state`);
  let probing = false;

  function save(row,patch) {
    const next = {...row,...patch};
    write.run(row.source,JSON.stringify(next));
    if (row.enabled !== next.enabled || row.cache !== next.cache || row.quality !== next.quality ||
        reason(row) !== reason(next)) onChange(row.source);
    return next;
  }

  function load(source) {
    if (!available.has(source)) reject(400,'UNKNOWN_SOURCE','未知音源。');
    const stored = read.get(source);
    const row = stored ? JSON.parse(stored.state) : {
      source,enabled:true,cache:true,quality:quality[source] || '',
      code:'',at:0,loggedIn:null,playable:null,version:'',checkedAt:0,retryAt:0,
      attempts:0,riskRevision:0
    };
    // Check lazily so a restart or an idle server needs no timer or background request.
    if (row.retryAt && row.retryAt <= Date.now()) return save(row,{retryAt:0});
    return row;
  }

  function configure(source,patch) {
    const row = load(source);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      reject(400,'INVALID_SETTINGS','请提交音源设置。');
    for (const [key,value] of Object.entries(patch)) {
      if (key === 'quality') {
        if (!qualities[source]?.includes(value)) reject(400,'INVALID_QUALITY','该音源不支持此音质。');
      } else if (!['enabled','cache'].includes(key) || typeof value !== 'boolean') {
        reject(400,'INVALID_SETTINGS','音源设置无效。');
      }
    }
    return config(save(row,patch));
  }

  function guard(source) {
    const row = load(source);
    if (reason(row)) reject(503,row.enabled ? row.code : 'DISABLED',reason(row));
  }

  function failed(row,code) {
    // A late response from another request must never downgrade an active block.
    if (hard(code)) return {
      code:row.code === '-460' ? '-460' : code,at:Date.now(),retryAt:0,attempts:0,
      riskRevision:row.riskRevision+1,playable:false,...(code === 'LOGIN' ? {loggedIn:false} : {})
    };
    if (hard(row.code) || !code) return {};
    const at = Date.now();
    if (transient(code)) return {
      code,at,attempts:Math.min(row.attempts+1,6),
      retryAt:row.attempts ? at+Math.min(300_000,30_000*2**(row.attempts-1)) : 0
    };
    return row.retryAt ? {} : {code,at,attempts:0};
  }

  function failure(source,code) {
    const row = load(source);
    save(row,failed(row,normalize(code)));
  }

  const clear = {code:'',at:0,retryAt:0,attempts:0};
  function success(source) {
    const row = load(source);
    if (row.code && !hard(row.code) && !row.retryAt) save(row,clear);
  }

  function view(row) {
    const {source,code,at,loggedIn,playable,version,checkedAt,retryAt} = row;
    const message = messages[code] || (!checkedAt ? '' : playable === true ? '检测可播放。' :
      playable === false ? '检测未能播放。' : '尚未确认可播放。');
    return {source,...config(row),blocked:reason(row),code,message,at,loggedIn,playable,version,checkedAt,retryAt};
  }

  async function probe(source,run) {
    const start = load(source);
    if (probing || (start.checkedAt && Date.now()-start.checkedAt < 30_000))
      reject(429,'PROBE_LIMIT','检测正在进行或间隔不足 30 秒，请稍后再试。');
    probing = true;
    try {
      let result, errorCode;
      try { result = await run(); }
      catch (err) { errorCode = normalize(err?.code) || 'OFFLINE'; }
      // Never persist upstream messages, error text, URLs or arbitrary version strings.
      const version = typeof result?.version === 'string' && /^v?\d{1,6}(?:\.\d{1,6}){0,3}$/.test(result.version)
        ? result.version : '';
      const loggedIn = boolean(result?.loggedIn);
      const playable = boolean(result?.playable);
      const code = errorCode || normalize(result?.code) || (loggedIn === false && playable !== true ? 'LOGIN' : '');
      const row = load(source);
      const stale = row.riskRevision !== start.riskRevision;
      const change = playable === true && !code && !stale ? clear : failed(row,code);
      const next = save(row,{version,loggedIn,playable:stale ? null : playable,checkedAt:Date.now(),...change});
      if (errorCode) reject(503,errorCode,messages[errorCode]);
      return view(next);
    } finally { probing = false; }
  }

  return {
    settings:source=>config(load(source)),configure,blocked:source=>reason(load(source)),
    guard,failure,success,probe,snapshot:()=>Array.from(available,source=>view(load(source)))
  };
};
