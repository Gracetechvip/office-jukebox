'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const create = require('../src/auth');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const options = { db, readBody:req=>req.data, json:(res,status,body)=>Object.assign(res,{status,body}) };
  let auth=create(options);
  async function call(method,path,data={},cookie='',expected=200) {
    const req={method,headers:{cookie},socket:{remoteAddress:'127.0.0.1'},data};
    const res={setHeader(k,v){this[k]=v;}};
    const handled=await auth.handle(req,res,'/api/'+path);
    assert.equal(handled,true);assert.equal(res.status,expected,path+' '+JSON.stringify(res.body));
    if(expected!==200) assert.equal(typeof res.body.error,'string');
    res.cookie=res['Set-Cookie']?.split(';')[0];
    return res;
  }
  return {db,call,reopen(){auth=create(options);}};
}
const first={account:'Owner',password:'testing_123'};
const second={account:'dj02',password:'testing_567',role:'admin'};

test('首次初始化防并发抢占，凭证不以原文落盘，过期会话不可使用',async t=>{
  const {db,call,reopen}=fixture(t);
  assert.deepEqual((await call('GET','auth/me')).body,{setupRequired:true,user:null});
  const results=await Promise.allSettled([call('POST','auth/setup',first),call('POST','auth/setup',second)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/系统已完成初始化/);
  const {cookie,body,...headers}=results.find(r=>r.status==='fulfilled').value;
  assert.equal(body.user.role,'owner');
  assert.match(headers['Set-Cookie'],/Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict/);
  const user=db.prepare('SELECT * FROM auth_users').get();
  assert.equal(user.password_hash.length,32);assert.equal(user.salt.length,32);
  assert.notEqual(db.prepare('SELECT token_hash FROM auth_sessions').get().token_hash,cookie.split('=')[1]);
  reopen();assert.equal((await call('GET','auth/me',{},cookie)).body.user.role,'owner');
  db.exec('UPDATE auth_sessions SET expires=1');
  await call('GET','admin/users',{},cookie,401);
  await call('POST','auth/setup',first,'',409);
});

test('用户管理、权限变更、停用、重置和会话注销',async t=>{
  const {call}=fixture(t);
  const {cookie:a}=await call('POST','auth/setup',first);
  await call('POST','admin/users',second,a);
  await call('POST','admin/users',{...second,account:'DJ02'},a,409);
  await call('PATCH','admin/users/1',{active:false},a,403);
  await call('PATCH','admin/users/1',{role:'admin'},a,403);
  await call('PATCH','admin/users/2',{role:'root'},a,400);
  const {cookie:b}=await call('POST','auth/login',second);
  await call('GET','admin/users',{},b,403);
  await call('POST','admin/users',first,b,403);
  await call('PATCH','admin/users/1',{active:false},b,403);
  const {users}= (await call('GET','admin/users',{},a)).body;
  assert.equal(users.length,2);assert.equal(users[0].account,'owner');
  assert.deepEqual(Object.keys(users[1]).sort(),['account','active','id','lastLogin','role']);
  assert.equal(users[1].active,true);assert.ok(users[1].lastLogin>0);
  await call('PATCH','admin/users/2',{role:'owner'},a);
  await call('GET','admin/users',{},b,401);
  const {cookie:c}=await call('POST','auth/login',second);
  await call('GET','admin/users',{},c);
  await call('PATCH','admin/users/2',{active:false},a);
  await call('GET','admin/users',{},c,401);
  await call('POST','auth/login',second,'',401);
  await call('PATCH','admin/users/2',{active:true,password:'changed123'},a);
  await call('POST','auth/login',second,'',401);
  const {cookie:d}=await call('POST','auth/login',{...second,password:'changed123'});
  await call('POST','auth/logout',{},d);
  await call('GET','admin/users',{},d,401);
});

test('修改自己的密码后轮换会话、撤销其他设备，限制重复尝试',async t=>{
  const {call}=fixture(t);
  const {cookie:a}=await call('POST','auth/setup',first);
  const {cookie:b}=await call('POST','auth/login',first);
  const {cookie:c}=await call('POST','auth/password',{oldPassword:first.password,password:'newPass_4321'},a);
  assert.notEqual(a,c);
  for(const cookie of [a,b]) await call('GET','admin/users',{},cookie,401);
  await call('GET','admin/users',{},c);
  await call('POST','auth/login',first,'',401);
  for(let i=0;i<11;i++) await call('POST','auth/login',{account:'owner',password:'bad'},'',400);
  await call('POST','auth/login',first,'',429);
});
