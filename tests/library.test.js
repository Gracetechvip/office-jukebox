'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {DatabaseSync}=require('node:sqlite');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {spawnSync}=require('node:child_process');
const library=require('../src/library');
function wav(){
  const out=Buffer.alloc(16044);out.write('RIFF');out.writeUInt32LE(out.length-8,4);out.write('WAVEfmt ',8);out.writeUInt32LE(16,16);out.writeUInt16LE(1,20);out.writeUInt16LE(1,22);out.writeUInt32LE(8000,24);out.writeUInt32LE(16000,28);out.writeUInt16LE(2,32);out.writeUInt16LE(16,34);out.write('data',36);out.writeUInt32LE(16000,40);return out;
}
async function setup(t){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'jukebox-library-')),root=path.join(base,'music'),dataDir=path.join(base,'data');
 fs.mkdirSync(path.join(root,'music2'),{recursive:true});fs.mkdirSync(dataDir);
 const file=path.join(root,'music2','09 林屿 - 海风.wav');fs.writeFileSync(file,wav());
 fs.writeFileSync(path.join(root,'music2','cover.jpg'),'image');
 const db=new DatabaseSync(':memory:');
 const archiveRoot=path.join(root,'archive-files');fs.mkdirSync(archiveRoot);
 const create=()=>library({db,root,dataDir,archiveRoot,search:async q=>[{title:q,source:'qq',cover:'https://y.gtimg.cn/test.jpg'}],json(res,code,obj){res.writeHead(code);res.end(JSON.stringify(obj));},async readBody(req){let b='';for await(const c of req)b+=c;return JSON.parse(b||'{}');}});
 const api=create();const app=http.createServer(async(req,res)=>{if(!await api.handle(req,res,req.url.split('?')[0],{role:req.headers.role||'owner'})){res.writeHead(404);res.end();}});
 t.after(()=>{app.close();db.close();if(path.dirname(base)===os.tmpdir()&&path.basename(base).startsWith('jukebox-library-'))fs.rmSync(base,{recursive:true,force:true});});
 app.listen(0,'127.0.0.1');await once(app,'listening');
 const call=(url='',opt)=>fetch(`http://127.0.0.1:${app.address().port}/api/`+url,opt);
 const post=(data={},role='owner',suffix='/scan',method='POST')=>call('admin/library'+suffix,{method,body:JSON.stringify(data),headers:{role}});
 const status=async()=>{for(let i=0;i<200;i++){const x=await (await call('admin/library')).json();if(!x.scanning)return x;await delay(25);}throw Error('scan timeout');};
 return {api,call,post,status,create,file,root,base,dataDir,archiveRoot};
}
test('archive is opt-in, survives scans, serves ranges and only matches unique exact metadata',async t=>{
 const {api,call,post,status,create,archiveRoot}=await setup(t);
 const meta={title:'海风',artist:'林屿',album:'潮汐',duration:1,cover:'https://y.gtimg.cn/cover.jpg'};
 const rel='专辑/风.wav';fs.mkdirSync(path.join(archiveRoot,'专辑'));
 for(const name of [rel,'second.wav','not-imported.wav'])fs.writeFileSync(path.join(archiveRoot,name),wav());
 assert.equal(api.findMatch(meta),null);
 const song=await api.importArchive(rel,meta);
 assert.equal(song.archived,true);assert.equal(song.source,'local');assert.equal(song.cover,meta.cover);
 assert.deepEqual(api.findArchive(rel),song);assert.deepEqual(api.findMatch(meta),song);
 for(const field of ['title','artist','album','duration'])assert.equal(api.findMatch({...meta,[field]:field==='duration'?2:'其他'}),null);
 assert.equal(api.findMatch({...meta,album:''}),null);
 await post();assert.equal((await status()).total,2);assert.equal(api.findArchive('not-imported.wav'),null);
 assert.deepEqual(create().findArchive(rel),song);assert.ok(api.available(song.id));
 const audio=await call('library/audio/'+song.id,{headers:{range:'bytes=0-3'}});
 assert.equal(audio.status,206);assert.equal(await audio.text(),'RIFF');
 assert.equal((await api.importArchive(rel,meta)).id,song.id);
 const second=await api.importArchive('second.wav',meta);assert.equal(api.findMatch(meta),null);
 await post({title:'改名'},'admin','/'+second.id,'PATCH');assert.deepEqual(api.findMatch(meta),song);
 fs.renameSync(path.join(archiveRoot,rel),path.join(archiveRoot,'moved.wav'));
 assert.equal(api.findMatch(meta),null);assert.equal(api.findArchive(rel),null);assert.equal(api.available(song.id),false);
});
test('archive rejects unsafe names, linked directories and manual scans into archive',async t=>{
 const {api,post,archiveRoot,root}=await setup(t);
 for(const rel of ['/a.wav','../music2/x.wav','C:\\x.wav','nested/../x.wav','a.txt','./x.wav'])await assert.rejects(api.importArchive(rel),{status:400});
 fs.symlinkSync(path.join(root,'music2'),path.join(archiveRoot,'jump'),process.platform==='win32'?'junction':'dir');
 await assert.rejects(api.importArchive('jump/09 林屿 - 海风.wav'),{status:400});
 assert.equal((await post({folder:'archive-files'})).status,400);assert.deepEqual(api.list(),[]);
});
test('read-only local scan, metadata confirmation, persistence, byte ranges and deleted files',async t=>{
 const {api,call,post,status,create,file}=await setup(t);
 assert.equal((await post({folder:'music2'})).status,202);
 const data=await status();assert.equal(data.total,1);assert.equal(data.folder,'music2');
 const [song]=api.list('林屿 海风');assert.equal(song.artist,'林屿');assert.equal(song.title,'海风');assert.equal(song.source,'local');assert.ok(api.available(song.id));
 const url='library/audio/'+song.id;const read=range=>call(url,{headers:{range}});
 const part=await read('bytes=0-3');assert.equal(part.status,206);assert.equal(await part.text(),'RIFF');assert.equal(part.headers.get('content-range'),'bytes 0-3/16044');
 assert.equal((await read('bytes=-4')).headers.get('content-length'),'4');assert.equal((await read('bytes=30000-')).status,416);
 assert.equal((await call(url,{method:'HEAD'})).headers.get('content-type'),'audio/wav');assert.equal(await (await call('library/cover/'+song.id)).text(),'image');
 const match=await (await post({id:song.id},'admin','/scrape')).json();assert.equal(match.candidates[0].title,'林屿 海风');assert.equal(api.find(song.id).title,'海风');
 const patch=data=>post(data,'admin','/'+song.id,'PATCH');assert.equal((await patch({cover:'http://localhost/photo'})).status,400);
 assert.equal((await patch({title:'风',cover:match.candidates[0].cover})).status,200);await post({},'admin');await status();assert.equal(create().find(song.id).title,'风');assert.deepEqual(fs.readFileSync(file),wav());
 fs.renameSync(file,file+'.gone');assert.equal(api.available(song.id),false);assert.equal((await call(url)).status,404);await post();assert.equal((await status()).total,0);
});
test('partial scans retain inaccessible paths and edits, but reconcile readable siblings',async t=>{
 const {post,status,root,file,api}=await setup(t);
 const sibling=path.join(root,'music20'),blocked=path.join(root,'blocked.wav');
 fs.mkdirSync(sibling);fs.writeFileSync(path.join(sibling,'gone.wav'),wav());fs.writeFileSync(blocked,wav());
 await post();assert.equal((await status()).total,3);
 const id=api.list('海风')[0].id;
 await post({title:'edited'},'admin','/'+id,'PATCH');
 fs.renameSync(path.join(sibling,'gone.wav'),path.join(sibling,'new.wav'));
 const {readdir,stat}=fs.promises;
 t.mock.method(fs.promises,'readdir',async(dir,...args)=>{
   if(dir===path.dirname(file))throw Object.assign(Error(),{code:'EACCES'});
   return readdir(dir,...args);
 });
 t.mock.method(fs.promises,'stat',async(f,...args)=>{
   if(f===blocked)throw Object.assign(Error(),{code:'EPERM'});
   return stat(f,...args);
 });
 await post();const result=await status();assert.match(result.error,/跳过 2/);
 assert.equal(result.total,3);assert.equal(api.find(id).title,'edited');
 assert.equal(api.list('blocked').length,1);assert.equal(api.list('gone').length,0);assert.equal(api.list('new').length,1);
});
test('unreadable selected root leaves the entire index and previous scope untouched',async t=>{
 const {post,status,root}=await setup(t);
 fs.writeFileSync(path.join(root,'other.wav'),wav());await post();const before=await status();
 t.mock.method(fs.promises,'readdir',async()=>{throw Object.assign(Error(),{code:'EACCES'});});
 await post({folder:'music2'});const after=await status();
 assert.match(after.error,/扫描失败/);assert.equal(after.folder,before.folder);assert.deepEqual(after.songs,before.songs);
});
test('reject folder escape and changing the scan root as ordinary admin',async t=>{
 const {post,call,root,base,status}=await setup(t);
 for(const folder of ['../','/tmp','C:\\Windows','music2/../../','\\\\server'])assert.equal((await post({folder})).status,400);
 assert.equal((await post({folder:'music2'},'admin')).status,403);assert.equal((await post({},'guest')).status,403);assert.equal((await call('admin/library',{headers:{role:'guest'}})).status,403);
 fs.mkdirSync(path.join(base,'other'));fs.writeFileSync(path.join(base,'other','private.wav'),wav());
 fs.symlinkSync(path.join(base,'other'),path.join(root,'jump'),process.platform==='win32'?'junction':'dir');
 assert.equal((await post({folder:'jump'})).status,400);await post();assert.equal((await status()).total,1);
});
test('ffmpeg conversion to a reusable seekable MP3',async t=>{
 if(spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status!==0)return t.skip('ffmpeg missing');
 const {post,status,file,call,dataDir}=await setup(t);
 assert.equal(spawnSync('ffmpeg',['-v','error','-i',file,'-metadata','title=Wind',file+'.flac'],{stdio:'ignore'}).status,0);
 await post();const flac=(await status()).songs.find(x=>x.filename.endsWith('.flac'));assert.equal(flac.title,'Wind');
 const spawn=t.mock.method(require('node:child_process').ChildProcess.prototype,'spawn');
 const {statSync}=fs;
 const oversized=t.mock.method(fs,'statSync',(f,...args)=>String(f).endsWith('.mp3')?{size:268435456}:statSync(f,...args));
 const rejected=await call('library/audio/'+flac.id);oversized.mock.restore();
 assert.equal(rejected.status,422);assert.deepEqual(fs.readdirSync(path.join(dataDir,'local-media')),[]);
 const ffmpeg=spawn.mock.calls.find(c=>c.arguments[0].file==='ffmpeg');
 assert.ok(ffmpeg);const args=ffmpeg.arguments[0].args;
 assert.equal(args[args.indexOf('-fs')+1],String(257*1024*1024));
 const req=()=>call('library/audio/'+flac.id,{headers:{range:'bytes=0-2'}});const [a,b]=await Promise.all([req(),req()]);assert.equal(a.status,206);assert.equal(b.headers.get('content-type'),'audio/mpeg');assert.equal(await a.text(),'ID3');assert.equal(fs.readdirSync(path.join(dataDir,'local-media')).length,1);
});
