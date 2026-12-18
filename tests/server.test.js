'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const base=fs.mkdtempSync(path.join(os.tmpdir(),'jukebox-server-test-'));
process.env.DATA_DIR=path.join(base,'data');fs.mkdirSync(process.env.DATA_DIR,{recursive:true});
process.env.MUSIC_ROOT=path.join(base,'music');fs.mkdirSync(process.env.MUSIC_ROOT,{recursive:true});
process.env.ARCHIVE_ROOT=path.join(base,'archive');fs.mkdirSync(process.env.ARCHIVE_ROOT,{recursive:true});
process.env.ARCHIVE_HOSTS='';
process.env.ARCHIVE_HOST_DIR='./archive';
process.env.NETEASE_URL='http://127.0.0.1:1';
process.env.PREFETCH_COUNT='0';
process.env.CACHE_MAX_MB='0';
process.env.MUSIC_SOURCES='netease';
const server=require('../server');

test('archive status is public, guests can request, and storage usage is available',async t=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const host='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));fs.rmSync(base,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
  const call=async(url,opt={})=>{
    const res=await fetch(host+url,opt);
    const text=await res.text();
    return {status:res.status,body:text?JSON.parse(text):null,headers:res.headers};
  };
  let cookie='';
  const setup=await call('/api/auth/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account:'owner',password:'password123'})});
  assert.equal(setup.status,200);
  cookie=setup.headers.get('set-cookie').split(';')[0];

  const empty=await call('/api/archive/status');
  assert.equal(empty.status,200);
  assert.deepEqual(empty.body.items,[]);
  assert.equal(empty.body.canRequest,true);

  const request=await call('/api/archive/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:'netease',id:'abc',title:'Song',artist:'A',album:'B',duration:180})});
  assert.equal(request.status,200);
  assert.equal(request.body.ok,true);
  assert.equal(request.body.status,'pending');

  const status=await call('/api/archive/status');
  assert.equal(status.body.items[0].id,'abc');
  assert.equal(status.body.items[0].status,'pending');

  const snapshot=await call('/api/admin/archive',{headers:{cookie}});
  assert.equal(snapshot.status,200);
  assert.equal(snapshot.body.usage.available,true);
  assert.equal(snapshot.body.settings.quotaGB,1000);
  assert.equal(snapshot.body.hostDir,'./archive');
  const post=(url,body,session='')=>call('/api/'+url,{method:'POST',headers:{cookie:session,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const rules={action:'office',settings:{intervalSec:10,maxPending:2,cooldownMin:3}};
  assert.equal((await post('admin/action',rules)).status,401);
  const helper={account:'helper',password:'helper-pass123'};
  assert.equal((await post('admin/users',helper,cookie)).status,200);
  const helperCookie=(await post('auth/login',helper)).headers.get('set-cookie').split(';')[0];
  assert.equal((await post('admin/action',rules,helperCookie)).status,403);
  assert.equal((await post('admin/archive',{action:'checkStorage'},helperCookie)).status,403);
  assert.equal((await post('admin/action',rules,cookie)).status,200);
  assert.deepEqual((await call('/api/admin/state',{headers:{cookie}})).body.office,rules.settings);
  const first=await post('queue/add',{source:'netease',id:'a'});
  assert.equal(first.status,200);
  const visitor=first.headers.get('set-cookie').split(';')[0];
  assert.equal((await post('queue/add',{source:'netease',id:'b'},visitor)).status,429);
  assert.equal((await post('queue/add',{source:'netease',id:'b'})).status,200);
  assert.equal((await call('/api/queue')).body.queue.length,2);
  const postArchive=(body,session=cookie)=>call('/api/admin/archive',{
    method:'POST',headers:{cookie:session,'Content-Type':'application/json'},body:JSON.stringify(body)
  });
  const patch={action:'settings',settings:{quotaGB:45,auto:true,onPlaylist:false,seconds:60,plays:0}};
  assert.equal((await postArchive({action:'checkStorage'})).status,200);
  assert.equal((await postArchive({action:'settings',settings:{hosts:'cdn.example.test'}})).status,200);
  assert.deepEqual((await call('/api/admin/archive',{headers:{cookie}})).body.allowedHosts,['cdn.example.test']);
  assert.equal((await postArchive({action:'settings',settings:{hosts:null}})).status,200);
  assert.equal((await postArchive(patch,'')).status,401);
  assert.equal((await postArchive(patch)).status,200);
  assert.equal((await postArchive({action:'settings',settings:{quotaGB:1001}})).status,400);
  assert.equal((await call('/api/admin/archive',{headers:{cookie}})).body.settings.quotaGB,45);
  const song=snapshot.body.requests[0].song;
  assert.equal((await postArchive({action:'reject',song})).status,200);
  assert.equal((await call('/api/archive/status')).body.items[0].status,'rejected');
  assert.equal((await postArchive({action:'approve',song,confirmed:true})).status,400);

  // The same guest address gets a small per-minute allowance.
  let last=0;
  for(let i=0;i<31;i++){
    const res=await fetch(host+'/api/archive/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:'netease',id:'rate'+i,title:'x'})});
    last=res.status;
  }
  assert.equal(last,429);
});
