import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../team/Code.gs', import.meta.url),'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url),'utf8');
const calendar = JSON.parse(html.match(/<script id="app-data".*?>(.*?)<\/script>/)[1]);
const sha = '1'.repeat(40);
const owner = 'rca.'+'a'.repeat(64), editor = 'rcm.'+'b'.repeat(64);
const hash = s => createHash('sha256').update(s).digest('hex');
const email = 'private@example.invalid';
const seed = {sha,calendar,email};
const another = 'rcm.'+'c'.repeat(64);
const codeFrom = message => message.body.match(/\b\d{8}\b/)[0];

// Emulate Apps Script in memory. No outbound requests, credentials or persistent state.
function setup() {
  const props = {}, calls = [], mails = [];
  let locked = false, now = 1000000;
  const store = {
    deleteProperty(k){delete props[k];},
    getProperties: () => ({...props}),
    getProperty: k => props[k] ?? null,
    setProperty(k,v) { assert.ok(Buffer.byteLength(v)<9000); props[k]=v; },
    setProperties(batch) { for (const [k,v] of Object.entries(batch)) this.setProperty(k,v); }
  };
  const blob = b => ({getBytes:()=>Buffer.from(b),getDataAsString:()=>Buffer.from(b).toString('utf8')});
  const context = {
    Date:class extends Date { static now(){return now;} },
    ContentService:{MimeType:{JSON:'json'},createTextOutput: s => ({setMimeType:()=>JSON.parse(s)})},
    PropertiesService:{getScriptProperties:()=>store},
    LockService:{getScriptLock:()=>({
      tryLock(){ if (locked) return false; locked=true; return true; },
      releaseLock(){ locked=false; }
    })},
    MailApp:{sendEmail(message){ assert.ok(locked); mails.push(message); }},
    UrlFetchApp:{fetch(url,opts){
      calls.push({url,opts});
      return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({digest:hash(owner)})};
    }},
    Utilities:{
      DigestAlgorithm:{SHA_256:'sha256'}, Charset:{UTF_8:'utf8'},
      computeDigest:(algo,s)=>Array.from(new Int8Array(createHash(algo).update(s).digest())),
      getUuid:randomUUID, newBlob:blob, gzip:b=>blob(gzipSync(b.getBytes())),
      ungzip:b=>blob(gunzipSync(b.getBytes())),base64Decode:s=>Buffer.from(s,'base64'),
      base64Encode:b=>Buffer.from(b).toString('base64')
    }
  };
  const {doPost,doGet} = runInNewContext(code+'\n({doPost,doGet})',context);
  const post = (action,token,params) => doPost({postData:{contents:JSON.stringify({...params,action,token})}});
  function login(token=editor,address=email) {
    const before = mails.length;
    assert.deepEqual(post('requestCode',undefined,{email:address}),{ok:true,active:true});
    assert.equal(mails.length,before+1);
    const response = post('verifyCode',token,{email:address,code:codeFrom(mails.at(-1))});
    assert.equal(response.role,'editor');
    return response;
  }
  return {post,doGet,doPost,props,calls,store,mails,login,mailApp:context.MailApp,advance:(ms=300001)=>{now+=ms;}};
}

test('未启用协作时访客只能读取状态，未授权请求不可更改成员或数据',()=>{
  const {post,doGet,doPost,props} = setup();
  assert.deepEqual(doGet(),{ok:true,service:'reddit-calendar-team-v1',active:false});
  assert.deepEqual(post('read'),{ok:true,active:false});
  assert.equal(doPost({postData:{contents:'bad'}}).code,'invalid');
  for(const action of ['list','add','remove','write']) {
    for(const token of [undefined,editor,'github_pat_mock']) assert.equal(post(action,token,seed).code,'auth');
  }
  assert.equal(post('read','').code,'auth');
  assert.equal(post('list','rca.'+'d'.repeat(64)).code,'owner');
  assert.deepEqual(props,{});
});

test('管理员摘要从固定地址获取并缓存五分钟，成员邮箱与凭据不进入公共数据',()=>{
  const {post,doGet,props,calls,advance,mails,login} = setup();
  const result = post('add',owner,seed);
  assert.equal(result.ok,true);
  assert.equal(result.members[0].email,email);
  assert.match(result.members[0].id,/^[0-9a-f]{32}$/);
  assert.deepEqual(post('list',owner),result);
  assert.equal(mails.length,0);
  assert.equal(post('read',editor).code,'auth');
  assert.deepEqual(login(),{ok:true,active:true,role:'editor',sha,calendar});
  assert.equal(mails[0].to,email);
  assert.match(mails[0].body,/10 分钟/);
  assert.match(mails[0].body,/勿转发/);
  assert.equal(doGet().active,true);
  assert.equal(post('read',owner).role,'owner');
  assert.equal(post('read',editor).role,'editor');
  assert.equal(post('list',editor).code,'owner');
  assert.deepEqual(post('read'),{ok:true,active:true,sha,calendar});
  assert.equal(calls.length,1);
  advance();
  assert.equal(post('list',owner).ok,true);
  assert.equal(calls.length,2);
  for (const {url,opts} of calls) {
    assert.match(url,/^https:\/\/raw\.githubusercontent\.com\/lan9-conol\/reddit-calendar\/calendar-data\/team-owner\.json\?t=\d+$/);
    assert.equal(opts.followRedirects,false);
  }
  for(const token of [editor,owner]) assert.ok(!JSON.stringify({props,calls}).includes(token));
  assert.ok(!JSON.stringify(post('read')).includes(email));
  assert.ok(Object.keys(props).includes('a1'));
});

test('协作写入依赖旧版本，添加成员不能重置排期，撤权后立即失去写入资格',()=>{
  const {post,login} = setup();
  const [{id}] = post('add',owner,seed).members;
  login();
  assert.equal(post('add',owner,seed).code,'duplicate');
  const next = structuredClone(calendar);
  next.days[0].title = '修改后的标题';
  next.updatedBy = email;
  const result = post('write',editor,{calendar:next,sha});
  assert.match(result.sha,/^[a-f0-9]{40}$/);
  assert.notEqual(result.sha,sha);
  assert.equal(result.calendar.updatedBy,'协作成员');
  assert.equal(post('write',owner,seed).code,'conflict');
  assert.equal(post('add',owner,{...seed,email:'second@example.invalid'}).members.length,2);
  assert.equal(post('remove',editor,{id}).code,'owner');
  assert.equal(post('remove',owner,{id}).members.length,1);
  assert.equal(post('remove',owner,{id}).code,'missing');
  assert.equal(post('write',editor,{sha:result.sha,calendar}).code,'auth');
  assert.equal(post('read',editor).code,'auth');
  assert.deepEqual(post('read').calendar,result.calendar);
  assert.equal(post('write',owner,{sha:result.sha,calendar}).ok,true);
});

test('存储中途失败时旧版本不变，锁内并发写入不会绕过版本校验',()=>{
  const {post,store,login} = setup();
  post('add',owner,seed);
  login();
  const original = store.setProperties;
  let competing;
  store.setProperties = batch=>{
    competing=post('write',owner,seed);
    store.setProperty('b0',batch.b0);
    throw Error('interrupted');
  };
  assert.deepEqual(post('write',editor,seed),{ok:false,code:'network'});
  assert.equal(competing.code,'network');
  assert.deepEqual(post('read'),{ok:true,active:true,sha,calendar});
  store.setProperties=original;
  assert.equal(post('write',editor,seed).ok,true);
});

test('拒绝凭据、非排期字段、损坏日期和错误数据结构，不覆盖最后可用版本',()=>{
  const {post,login} = setup();
  post('add',owner,seed);
  login();
  for (const mutate of [
    c=>c.days[0].notes.push(owner), c=>c.days[0].notes.push('github_pat_mock'),
    c=>c.token=editor,c=>c.version=4,c=>c.days[0].date='2027-02-31',
    c=>c.days[0].week=99,c=>c.days[0].url='javascript:alert(1)',
    c=>c.weeklyEdit[1][0].t='',c=>c.days[0].status='unknown',c=>c.rules[0].flairMode='bad'
  ]) {
    const data=structuredClone(calendar);
    mutate(data);
    assert.deepEqual(post('write',editor,{sha,calendar:data}),{ok:false,code:'invalid'});
  }
  assert.deepEqual(post('read').calendar,calendar);
});

test('仅接受单个邮箱授权，旧设备条目可移除，客户端不能指定 ID',()=>{
  const {post,props,mails} = setup();
  const id = hash(editor).slice(0,32), addedAt = new Date().toISOString();
  props.state = JSON.stringify({file:null,members:[{id,name:'old',addedAt}]});
  assert.deepEqual(post('list',owner).members,[{id,email:'',addedAt}]);
  assert.equal(post('read',editor).code,'auth');
  assert.equal(post('remove',owner,{id}).members.length,0);
  assert.equal(post('add',owner,{id,...seed}).code,'invalid');
  assert.equal(post('add',owner,{id,name:'old',sha,calendar}).code,'invalid');
  for (const bad of [null,{},'wrong',email+',a@b.co',email+';a@b.co',email+'\r\nCc:a@b.co']) {
    assert.equal(post('add',owner,{...seed,email:bad}).code,'invalid');
    assert.equal(post('requestCode',undefined,{email:bad}).code,'invalid');
  }
  assert.equal(post('add',owner,{...seed,email:' '+email.toUpperCase()+' '}).members[0].email,email);
  assert.equal(post('add',owner,{email}).code,'duplicate');
  assert.equal(post('read',editor).code,'auth');
  assert.equal(mails.length,0);
});

test('发送接口以相同响应保护名单，重复请求不重发，成功后验证码不可复用',()=>{
  const {post,props,mails,advance} = setup();
  const send = address => post('requestCode',undefined,{email:address});
  assert.deepEqual(send(email),{ok:true,active:false});
  post('add',owner,seed);
  const unknown = send('unknown@example.invalid');
  assert.deepEqual(unknown,{ok:true,active:true});
  assert.equal(mails.length,0);
  assert.deepEqual(send(email.toUpperCase()),unknown);
  advance(59999);
  assert.deepEqual(send(email),unknown);
  assert.equal(mails.length,1);
  const code = codeFrom(mails[0]);
  assert.ok(!JSON.stringify(props).includes('"'+code+'"'));
  assert.equal(post('verifyCode',editor,{email:'unknown@example.invalid',code}).code,'expired');
  assert.equal(post('verifyCode',owner,{email,code}).code,'auth');
  assert.equal(post('verifyCode',editor,{email,code}).role,'editor');
  assert.equal(post('verifyCode',another,{email,code}).code,'expired');
  assert.equal(post('read',another).code,'auth');
  assert.ok(!JSON.stringify(props).includes(editor));
  assert.ok(!JSON.stringify(post('list',owner)).includes(hash(editor)));
});

test('验证码连续输错五次失效，重新发送撤销前码，十分钟整过期',()=>{
  const {post,mails,advance} = setup();
  post('add',owner,seed);
  const send = () => {
    post('requestCode',undefined,{email});
    return codeFrom(mails.at(-1));
  };
  const verify = code => post('verifyCode',editor,{email,code});
  const first = send(), wrong = first === '00000000' ? '11111111' : '00000000';
  for (let i=0;i<5;i++) assert.equal(verify(wrong).code,'expired');
  assert.equal(verify(first).code,'expired');
  advance(60000);
  const second = send();
  advance(60000);
  const third = send();
  if(second !== third) assert.equal(verify(second).code,'expired');
  advance(600000);
  assert.equal(verify(third).code,'expired');
  const fourth = send();
  advance(599999);
  assert.equal(verify(fourth).role,'editor');
});

test('多浏览器会话独立，退出只影响当前会话，移除并重加不会恢复旧会话或验证码',()=>{
  const {post,mails,advance,login} = setup();
  const [{id}] = post('add',owner,seed).members;
  login();
  advance(60000);
  login(another);
  assert.equal(post('read',editor).role,'editor');
  assert.deepEqual(post('logout',editor,{token:another}),{ok:true,active:true});
  assert.equal(post('read',editor).code,'auth');
  assert.equal(post('read',another).role,'editor');
  assert.equal(post('logout',owner).code,'auth');
  advance(60000);
  login();
  advance(60000);
  post('requestCode',undefined,{email});
  const code = codeFrom(mails.at(-1));
  assert.deepEqual(post('remove',owner,{id}),{ok:true,members:[],active:true});
  assert.notEqual(post('add',owner,{email}).members[0].id,id);
  for(const token of [editor,another]) assert.equal(post('write',token,seed).code,'auth');
  assert.equal(post('verifyCode',editor,{email,code}).code,'expired');
  assert.deepEqual(post('read'),{ok:true,active:true,sha,calendar});
});

test('发送失败返回网络错误并作废验证码，保留原有会话及排期',()=>{
  const {post,login,advance,mailApp} = setup();
  post('add',owner,seed);
  login();
  advance(60000);
  let code;
  mailApp.sendEmail = message=>{code=codeFrom(message); throw Error('failed');};
  assert.deepEqual(post('requestCode',undefined,{email}),{ok:false,code:'network'});
  assert.equal(post('verifyCode',another,{email,code}).code,'expired');
  assert.equal(post('read',editor).role,'editor');
});

test('滚动 24 小时每邮箱最多 10 封，服务合计最多 80 封',()=>{
  const {post,mails,advance} = setup();
  const send = address => post('requestCode',undefined,{email:address});
  for(let i=0;i<8;i++){
    const address = 'user'+i+'@example.invalid';
    post('add',owner,{...seed,email:address});
    for(let j=0;j<10;j++){
      assert.deepEqual(send(address),{ok:true,active:true});
      advance(60000);
    }
    if(i<7) assert.deepEqual(send(address),{ok:true,active:true});
    assert.equal(mails.length,10*(i+1));
  }
  assert.equal(send('user0@example.invalid').code,'rate');
  assert.equal(send('unknown@example.invalid').code,'rate');
  advance(86400000);
  assert.equal(send('user0@example.invalid').ok,true);
  assert.equal(mails.length,81);
});

test('每个邮箱只保留最近八个会话，其他邮箱的授权保持独立',()=>{
  const {post,login,advance} = setup();
  const otherEmail = 'second@example.invalid';
  post('add',owner,seed);
  post('add',owner,{email:otherEmail});
  login(another,otherEmail);
  const browsers = Array.from({length:9},(_,i)=>'rcm.'+hash('browser'+i));
  for(const token of browsers) {
    login(token);
    advance(60000);
  }
  assert.equal(post('read',browsers[0]).code,'auth');
  for(const token of browsers.slice(1)) assert.equal(post('read',token).role,'editor');
  assert.equal(post('read',another).role,'editor');
});

test('首次添加缺少排期或排期无效时不保存名单，也不能请求验证码',()=>{
  const {post,mails} = setup();
  for(const fields of [{email},{email,sha,calendar:{version:5}}]) {
    assert.equal(post('add',owner,fields).code,'invalid');
    assert.deepEqual(post('list',owner),{ok:true,members:[],active:false});
    assert.deepEqual(post('requestCode',undefined,{email}),{ok:true,active:false});
    assert.equal(mails.length,0);
  }
});
