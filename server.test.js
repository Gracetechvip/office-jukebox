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
process.env.PREFETCH_COUNT='0';
process.env.CACHE_MAX_MB='0';
process.env.MUSIC_SOURCES='netease';
const server=require('./server');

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

  // The same guest address gets a small per-minute allowance.
  let last=0;
  for(let i=0;i<31;i++){
    const res=await fetch(host+'/api/archive/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:'netease',id:'rate'+i,title:'x'})});
    last=res.status;
  }
  assert.equal(last,429);
});
