'use strict';
const fs = require('node:fs');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const {checkStorage} = require('./archive-worker');
const {R_OK,W_OK,X_OK,O_RDONLY,O_NOFOLLOW,O_NONBLOCK} = fs.constants;

// Check each component, including links that happen to point back into the tree.
function directory(input) {
  if (!input || !path.isAbsolute(input) || input.split(/[\\/]/).includes('..'))
    throw Error('请指定不含 .. 的绝对路径');
  const dir = path.resolve(input);
  let current = path.parse(dir).root;
  if (dir === current) throw Error('不能使用文件系统根目录');
  for (const part of dir.slice(current.length).split(path.sep)) {
    current = path.join(current,part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw Error('拒绝符号链接：'+current);
    if (!stat.isDirectory()) throw Error('不是目录：'+current);
  }
  if (fs.realpathSync(dir) !== dir) throw Error('目录真实路径不一致');
  fs.accessSync(dir,R_OK|X_OK);
  return dir;
}

function readSample(file) {
  const before = fs.lstatSync(file,{bigint:true});
  if (!before.isFile()) throw Error('拒绝链接或非普通文件：'+file);
  const fd = fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd,{bigint:true});
    if (opened.dev !== before.dev || opened.ino !== before.ino || fs.realpathSync(file) !== file)
      throw Error('文件路径已改变：'+file);
    if (!fs.readSync(fd,Buffer.alloc(1),0,1,0)) throw Error('文件为空：'+file);
  } finally { fs.closeSync(fd); }
}

async function music(root) {
  const dirs = [directory(root)];
  let count = 0, entries = 0, visited = 0;
  // Bound both directory opens and entries, even on a large, empty NAS share.
  while (dirs.length && visited++ < 32) {
    const dir = directory(dirs.shift());
    for await (const item of await fs.promises.opendir(dir)) {
      const file = path.join(dir,item.name);
      if (item.isSymbolicLink()) throw Error('拒绝符号链接：'+file);
      if (item.isDirectory()) dirs.push(file);
      else if (item.isFile() && /\.(mp3|wav|flac|ape|ogg|opus|m4a|aac|wma)$/i.test(item.name)) {
        readSample(file);
        count++;
      }
      if (++entries >= 1024 || count >= 5) break;
    }
    if (entries >= 1024 || count >= 5) break;
  }
  return '根目录可遍历；'+(count ? `抽样读取 ${count} 个音频文件成功` : '抽样范围内未找到音频，未验证文件读取权限');
}

module.exports = async function storageCheck({dataDir,musicRoot,archiveRoot,folder='',appDir}) {
  const rows = [];
  const user = `uid=${process.geteuid?.() ?? '不适用'} gid=${process.getegid?.() ?? '不适用'}`;
  async function check(label,target,hint,run) {
    let ok = true, message;
    try { message = await run(); }
    catch (err) {
      ok = false;
      const reason = err.publicMessage || (err.code ? `${err.code} ${err.path || ''}` : err.message);
      message = `${reason}；${hint}`;
    }
    rows.push({label,path:target || '',ok,message:`${message}（${user}）`});
  }
  const writeHint = '确认以读写模式挂载，检查可用空间，并授予运行用户目录读写和遍历权限';
  await check('程序目录',appDir,'检查程序挂载、目录遍历和 server.js 读取权限',()=>{
    readSample(path.join(directory(appDir),'server.js'));
    return '程序入口可读';
  });
  await check('数据库',dataDir,writeHint+'及 jukebox.db 读写权限',()=>{
    const dir = directory(dataDir);
    const db = path.join(dir,'jukebox.db');
    const stat = fs.lstatSync(db,{throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw Error('数据库不是普通文件，不能使用链接');
    if (stat) fs.accessSync(db,R_OK|W_OK);
    checkStorage(dir,'');
    return stat ? '数据库读写权限正常，数据目录读写成功' : '数据目录读写成功，尚无数据库文件';
  });
  const cache = dataDir && path.join(dataDir,'cache');
  await check('音频缓存',cache,writeHint,()=>{
    if (!(Number(process.env.CACHE_MAX_MB ?? 2048)>0)) return '缓存未启用，已跳过';
    directory(dataDir);
    checkStorage(directory(cache),'');
    return '缓存目录读写成功';
  });
  await check('归档目录',archiveRoot,'检查归档根目录及子目录是否存在；'+writeHint,()=>{
    if (!archiveRoot) return '归档目录未启用，已跳过';
    const root = directory(archiveRoot);
    // The worker can create folder components. Preflight to avoid provisioning them here.
    if (folder) {
      if (typeof folder !== 'string' || folder.split('/').some(p=>!p || p==='.' || p==='..' || /[:\\]/.test(p)))
        throw Error('归档子目录越界或格式无效');
      directory(path.join(root,folder));
    }
    checkStorage(root,folder);
    return `归档目录读写成功${folder ? '：'+folder : ''}`;
  });
  await check('曲库目录',musicRoot,'检查曲库挂载，使用真实目录并授予目录读取、遍历和音频文件读取权限',()=>
    musicRoot ? music(musicRoot) : '曲库目录未启用，已跳过');
  for (const tool of ['ffmpeg','ffprobe']) {
    await check(tool,tool,`请安装 ${tool}，检查运行环境 PATH 和执行权限`,async()=>{
      const {stdout} = await exec(tool,['-version'],{timeout:4000,maxBuffer:65536,windowsHide:true});
      if (!stdout.startsWith(tool+' version ')) throw Error('版本输出异常');
      return stdout.split(/\r?\n/)[0].slice(0,160);
    });
  }
  return rows;
};
