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
const id = hash(editor).slice(0,32);
const seed = {sha,calendar,id,name:'private@example.invalid'};

// Emulate Apps Script in memory. No outbound requests, credentials or persistent state.
function setup() {
  const props = {}, calls = [];
  let locked = false, now = 1000000;
  const store = {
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
  return {post,doGet,doPost,props,calls,store,advance:()=>{now+=300001;}};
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

test('管理员摘要从固定地址获取并缓存五分钟，私有备注与凭据不进入公共数据',()=>{
  const {post,doGet,props,calls,advance} = setup();
  const result = post('add',owner,seed);
  assert.equal(result.ok,true);
  assert.equal(result.members[0].name,seed.name);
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
  assert.ok(!JSON.stringify(post('read')).includes(seed.name));
  assert.ok(Object.keys(props).includes('a1'));
});

test('协作写入依赖旧版本，添加成员不能重置排期，撤权后立即失去写入资格',()=>{
  const {post} = setup();
  assert.equal(post('add',owner,seed).ok,true);
  assert.equal(post('add',owner,seed).code,'duplicate');
  const next = structuredClone(calendar);
  next.days[0].title = '修改后的标题';
  next.updatedBy = seed.name;
  const result = post('write',editor,{calendar:next,sha});
  assert.match(result.sha,/^[a-f0-9]{40}$/);
  assert.notEqual(result.sha,sha);
  assert.equal(result.calendar.updatedBy,'协作成员');
  assert.equal(post('write',owner,seed).code,'conflict');
  assert.equal(post('add',owner,{...seed,id:'c'.repeat(32)}).members.length,2);
  assert.equal(post('remove',editor,{id}).code,'owner');
  assert.equal(post('remove',owner,{id}).members.length,1);
  assert.equal(post('remove',owner,{id}).code,'missing');
  assert.equal(post('write',editor,{sha:result.sha,calendar}).code,'auth');
  assert.equal(post('read',editor).code,'auth');
  assert.deepEqual(post('read').calendar,result.calendar);
  assert.equal(post('write',owner,{sha:result.sha,calendar}).ok,true);
});

test('存储中途失败时旧版本不变，锁内并发写入不会绕过版本校验',()=>{
  const {post,store} = setup();
  post('add',owner,seed);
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
  const {post} = setup();
  post('add',owner,seed);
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
