'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const check = require('../src/storage-check');

function fixture(t) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(),'jukebox-check-'));
  t.after(()=>temp.remove());
  const appDir = fs.realpathSync(temp.path);
  const mkdir = name=>{
    const dir = path.join(appDir,name);
    fs.mkdirSync(dir,{recursive:true});
    return dir;
  };
  const prev = process.env.CACHE_MAX_MB;
  process.env.CACHE_MAX_MB = '1';
  t.after(()=>{ if (prev === undefined) delete process.env.CACHE_MAX_MB; else process.env.CACHE_MAX_MB = prev; });
  fs.writeFileSync(path.join(appDir,'server.js'),'test');
  const dataDir = mkdir('data');
  fs.writeFileSync(path.join(dataDir,'jukebox.db'),'preserve');
  return {appDir,dataDir,musicRoot:mkdir('music'),archiveRoot:mkdir('archive')};
}

test('probes clean up, preserve existing files and read nested audio',async t=>{
  const opts = fixture(t);
  const cache = path.join(opts.dataDir,'cache');
  const album = path.join(opts.musicRoot,'album');
  const archive = path.join(opts.archiveRoot,'songs');
  for (const dir of [cache,album,archive]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(album,'track.FLAC'),'audio');
  fs.writeFileSync(path.join(archive,'.jukebox-check-old.tmp'),'keep');
  const rows = await check({...opts,folder:'songs'});
  assert.equal(rows.length,7);
  for (const row of rows) {
    assert.equal(typeof row.ok,'boolean');
    assert.match(row.message,/uid=.*gid=/);
    if (!['ffmpeg','ffprobe'].includes(row.label)) assert.ok(row.ok,row.message);
    else assert.match(row.message,row.ok ? /version/ : /PATH/);
  }
  assert.match(rows.find(r=>r.label==='曲库目录').message,/1 个音频/);
  assert.deepEqual(fs.readdirSync(cache),[]);
  assert.deepEqual(fs.readdirSync(opts.dataDir).sort(),['cache','jukebox.db']);
  assert.equal(fs.readFileSync(path.join(opts.dataDir,'jukebox.db'),'utf8'),'preserve');
  assert.deepEqual(fs.readdirSync(archive),['.jukebox-check-old.tmp']);
  assert.equal(fs.readFileSync(path.join(archive,'.jukebox-check-old.tmp'),'utf8'),'keep');
});

test('rejects traversal, missing subfolders and empty audio without creating directories',async t=>{
  const opts = fixture(t);
  fs.writeFileSync(path.join(opts.musicRoot,'empty.mp3'),'');
  for (const folder of ['../data','..\\data','missing']) {
    const rows = await check({...opts,folder});
    for (const label of ['归档目录','音频缓存','曲库目录']) assert.equal(rows.find(r=>r.label===label).ok,false);
    assert.match(rows.find(r=>r.label==='曲库目录').message,/empty.mp3/);
  }
  assert.deepEqual(fs.readdirSync(opts.archiveRoot),[]);
});

test('rejects linked directories including intermediate components',async t=>{
  const opts = fixture(t);
  for (const dir of [path.join(opts.dataDir,'cache'),path.join(opts.musicRoot,'link'),path.join(opts.archiveRoot,'link')])
    fs.symlinkSync(opts.appDir,dir,'junction');
  const rows = await check({...opts,folder:'link/data'});
  for (const label of ['归档目录','音频缓存','曲库目录']) {
    const row = rows.find(r=>r.label===label);
    assert.equal(row.ok,false);
    assert.match(row.message,/链接/);
  }
});

test('reports disabled roots and cache as skipped, not verified',async t=>{
  const opts = fixture(t);
  process.env.CACHE_MAX_MB = '0';
  const rows = await check({...opts,musicRoot:null,archiveRoot:''});
  assert.equal(rows.filter(r=>r.ok && r.message.includes('未启用')).length,3);
});

test('failed probe sync leaves no temporary file or changed database',async t=>{
  const opts = fixture(t);
  fs.mkdirSync(path.join(opts.dataDir,'cache'));
  t.mock.method(fs,'fsyncSync',()=>{throw Object.assign(Error('full'),{code:'ENOSPC'});});
  const rows = await check(opts);
  assert.equal(rows.filter(r=>!r.ok && r.message.includes('ENOSPC')).length,3);
  assert.deepEqual(fs.readdirSync(opts.dataDir,{recursive:true}).sort(),['cache','jukebox.db']);
  assert.deepEqual(fs.readdirSync(opts.archiveRoot),[]);
  assert.equal(fs.readFileSync(path.join(opts.dataDir,'jukebox.db'),'utf8'),'preserve');
});
