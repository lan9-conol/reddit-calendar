import assert from "node:assert/strict";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const script = id => html.match(new RegExp('<script[^>]*\\bid="' + id + '"[^>]*>([\\s\\S]*?)</script>'))?.[1];
const textContent = script("app-data");
const calendar = JSON.parse(textContent), sha = "1".repeat(40), next = "2".repeat(40);
const server = readFileSync(new URL("../team/Code.gs", import.meta.url), "utf8");
const endpoint = "https://script.google.com/macros/s/" + "T".repeat(64) + "/exec";
const pat = "github_pat_" + "mock", member = "rcm." + "b".repeat(64);
const digest = value => createHash("sha256").update(value).digest("hex");
const params = {email:"editor@conol.ai"};
const secondMember = "rcm." + "c".repeat(64);
assert.ok(script("team-transport"), "Missing script #team-transport");

// Exercise the real client and server together. All I/O terminates in this fixture.
function fixture() {
  const gitCalls = [], requests = [], props = {}, mail = [];
  let ownerDigest = null, now = 1800000000000;
  const hooks = { offline:false, response:null, gitData:{sha,calendar} };
  const git = {
    async verify(token) { gitCalls.push(["verify",token]); return true; },
    async proveOwner(token, hash) { gitCalls.push(["proveOwner",token,hash]); ownerDigest = hash; },
    async read(token) { gitCalls.push(["read",token]); return structuredClone(hooks.gitData); },
    async write(token, base, data) {
      gitCalls.push(["write",token,base]);
      return hooks.gitData = {sha:next,calendar:structuredClone(data)};
    }
  };
  const blob = b => ({getBytes:()=>Buffer.from(b),getDataAsString:()=>Buffer.from(b).toString("utf8")});
  const handle = runInNewContext(server+"\ndoPost", {
    Date:class extends Date { static now() { return now; } },
    MailApp:{
      getRemainingDailyQuota:()=>100,
      sendEmail(to,subject,body) {
        mail.push(typeof to === "string" ? {to,subject,body} : to);
      }
    },
    ContentService:{MimeType:{JSON:"json"},createTextOutput:text=>({setMimeType:()=>text})},
    LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
    PropertiesService:{getScriptProperties:()=>({
      getProperty:k=>props[k]??null, setProperty:(k,v)=>{props[k]=v;}, deleteProperty:k=>delete props[k],
      getProperties:()=>({...props}),setProperties:batch=>Object.assign(props,batch)
    })},
    UrlFetchApp:{fetch:()=>({
      getResponseCode:()=>ownerDigest ? 200 : 404,
      getContentText:()=>JSON.stringify({digest:ownerDigest})
    })},
    Utilities:{
      DigestAlgorithm:{SHA_256:"sha256"}, Charset:{UTF_8:"utf8"},
      computeDigest:(algo,s)=>Array.from(createHash(algo).update(s).digest()),
      getUuid:randomUUID, newBlob:blob, gzip:b=>b, ungzip:b=>b,
      base64Decode:s=>Buffer.from(s,"base64"),base64Encode:b=>Buffer.from(b).toString("base64")
    }
  });
  const fetcher = async (url,options) => {
    requests.push({url:String(url),options});
    if (hooks.offline) throw new Error("offline " + member);
    if (hooks.response) return hooks.response();
    const result = handle({postData:{contents:options.body}});
    return new Response(result,{headers:{"Content-Type":"application/json"}});
  };
  function client() {
    const storage = new Map();
    const document = {getElementById:id=>id==="app-data"?{textContent}:null};
    const localStorage = {getItem:k=>storage.get(k)??null,
      setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
    const create = runInNewContext(script("calendar-core")+"\n"+script("team-transport")+"\ncreateTeamRemote", {
      document,localStorage,URL,structuredClone,crypto:webcrypto,AbortController,setTimeout,clearTimeout,
      TextEncoder,TextDecoder,atob,btoa
    });
    return create(git,endpoint,fetcher);
  }
  function checkRequests() {
    assert.ok(requests.length > 0);
    for (const {url,options} of requests) {
      assert.equal(url,endpoint);
      assert.equal(options.method,"POST");
      assert.equal(options.credentials,"omit");
      assert.ok(!JSON.stringify({url,options}).includes(pat));
      assert.equal(new Headers(options.headers).get("authorization"),null);
    }
    for (const value of [member,secondMember,params.email]) assert.ok(!JSON.stringify(gitCalls).includes(value));
  }
  async function requestCode(remote) {
    const before = mail.length;
    await remote.requestCode(params.email);
    assert.equal(mail.length,before+1);
    const message = mail.at(-1);
    assert.equal(message.to,params.email);
    const code = String(message.body).match(/(?:^|\D)(\d{8})(?!\d)/)?.[1];
    assert.ok(code,"模拟邮箱应收到八位验证码");
    return code;
  }
  async function login(remote,token = member) {
    const code = await requestCode(remote);
    return remote.verifyCode(params.email,code,token);
  }
  return {client,hooks,gitCalls,requests,checkRequests,mail,requestCode,login,advance:ms=>{now+=ms;}};
}

async function activate(t) {
  const admin = t.client();
  await admin.verify(pat);
  const snapshot = await admin.read(pat);
  assert.equal(snapshot.sha,sha);
  const added = await admin.manage(pat,"add",params,snapshot.sha);
  assert.equal(added.active,true);
  assert.match(added.members[0].id,/^[0-9a-f]{32}$/);
  assert.equal(added.members[0].email,params.email);
  assert.ok(Number.isFinite(Date.parse(added.members[0].addedAt)));
  t.memberId = added.members[0].id;
  return admin;
}

test("首次授权前访客读取 GitHub 排期，只有工作账号能写入",async()=>{
  const t = fixture(), admin = t.client(), guest = t.client();
  assert.equal((await guest.read()).sha,sha);
  await assert.rejects(guest.write("",sha,calendar));
  await assert.rejects(guest.read(member), {code:"auth"});
  await assert.rejects(guest.manage(member,"add",params,sha));
  assert.ok(!t.gitCalls.some(([method])=>method === "write"));
  await admin.verify(pat);
  const current = await admin.read(pat);
  assert.equal((await admin.write(pat,current.sha,current.calendar)).sha,next);
  assert.equal(t.gitCalls.filter(([method])=>method === "write").length,1);
  t.checkRequests();
});

test("首次加人使用仓库最新数据作起点，GitHub 令牌不进入团队服务",async()=>{
  const t = fixture();
  t.hooks.gitData = structuredClone(t.hooks.gitData);
  t.hooks.gitData.calendar.days[0].title = "来自 GitHub 的最新排期";
  const admin = await activate(t);
  const editor = t.client();
  await t.login(editor);
  await editor.verify(member);
  const opened = await editor.read(member);
  assert.equal(opened.sha,sha);
  assert.equal(opened.calendar.days[0].title,"来自 GitHub 的最新排期");
  const list = await admin.manage(pat,"list",{},opened.sha);
  assert.equal(list.members[0].email,params.email);
  assert.deepEqual(Object.keys(list.members[0]).sort(),["addedAt","email","id"]);
  const add = t.requests.map(({options})=>JSON.parse(options.body)).find(r=>r.action === "add");
  assert.equal(add.email,params.email);
  assert.ok(!("id" in add || "name" in add));
  assert.equal(add.sha,sha);
  assert.equal(add.calendar.days[0].title,opened.calendar.days[0].title);
  assert.ok(t.gitCalls.some(([method,key,hash])=>method==="proveOwner" && key===pat && hash===digest(add.token)));
  assert.ok(!t.gitCalls.some(([method])=>method==="write"));
  t.checkRequests();
});

test("首次加人时发现仓库排期另有更新则停止，不以旧数据启用协作",async()=>{
  const t = fixture(), admin = t.client();
  await admin.verify(pat);
  await admin.read(pat);
  t.hooks.gitData = {sha:next,calendar};
  await assert.rejects(admin.manage(pat,"add",params,sha),{code:"conflict"});
  assert.ok(!t.requests.some(({options})=>JSON.parse(options.body).action==="add"));
  t.checkRequests();
});

test("未添加的邮箱无法收取验证码，错误或已使用的验证码不能授予编辑权限",async()=>{
  const t = fixture(), editor = t.client();
  await activate(t);
  const unknown = "not-on-list@conol.ai";
  await editor.requestCode(unknown);
  assert.equal(t.mail.length,0);
  await assert.rejects(editor.verifyCode(unknown,"12345678",member),{code:"expired"});
  await assert.rejects(editor.write(member,sha,calendar),{code:"auth"});

  const code = await t.requestCode(editor);
  const wrong = code === "00000000" ? "00000001" : "00000000";
  await assert.rejects(editor.verifyCode(params.email,wrong,member),{code:"expired"});
  await assert.rejects(editor.read(member),{code:"auth"});
  assert.equal((await editor.verifyCode(params.email,code,member)).sha,sha);
  const requests = t.requests.map(r=>JSON.parse(r.options.body));
  assert.ok(requests.some(r=>r.action==="requestCode" && r.email===params.email));
  assert.deepEqual(requests.at(-1),{action:"verifyCode",email:params.email,code,token:member});
  await assert.rejects(editor.verifyCode(params.email,code,secondMember),{code:"expired"});
  await assert.rejects(editor.read(secondMember),{code:"auth"});
  assert.equal((await editor.read(member)).sha,sha);
  t.checkRequests();
});

test("同一工作邮箱在两台浏览器独立验证，退出一台不影响另一台，移除成员后排期不变",async()=>{
  const t = fixture(), admin = await activate(t);
  const first = t.client(), second = t.client();
  await t.login(first);
  await assert.rejects(second.read(secondMember),{code:"auth"});
  t.advance(120000);
  await t.login(second,secondMember);
  const original = await first.read(member);
  assert.equal((await second.read(secondMember)).sha,original.sha);
  await first.logout(member);
  await assert.rejects(first.read(member),{code:"auth"});
  await assert.rejects(first.write(member,sha,calendar),{code:"auth"});
  const edit = await second.read(secondMember);
  edit.calendar.days[0].title = "另一台浏览器更新的排期";
  const saved = await second.write(secondMember,edit.sha,edit.calendar);
  t.advance(120000);
  const renewed = "rcm." + "d".repeat(64);
  assert.equal((await t.login(first,renewed)).sha,saved.sha);
  await admin.manage(pat,"remove",{id:t.memberId},saved.sha);
  await assert.rejects(first.read(renewed),{code:"auth"});
  await assert.rejects(first.write(renewed,saved.sha,calendar),{code:"auth"});
  await assert.rejects(second.read(secondMember),{code:"auth"});
  await assert.rejects(second.write(secondMember,saved.sha,calendar),{code:"auth"});
  const publicView = await t.client().read();
  assert.equal(publicView.sha,saved.sha);
  assert.equal(publicView.calendar.days[0].title,edit.calendar.days[0].title);
  assert.ok(!JSON.stringify(publicView).includes(params.email));
  t.checkRequests();
});

test("成员写入后访客可读，其他人不能覆盖新版本，管理员撤销后立即拒绝写入",async()=>{
  const t = fixture(), admin = await activate(t);
  const editor = t.client(), guest = t.client();
  await t.login(editor);
  await editor.verify(member);
  const current = await editor.read(member);
  current.calendar.days[0].title = "成员的新标题";
  const result = await editor.write(member,current.sha,current.calendar);
  assert.notEqual(result.sha,current.sha);
  const view = await guest.read();
  assert.equal(view.calendar.days[0].title,"成员的新标题");
  assert.ok(!JSON.stringify(view).includes(params.email));
  await assert.rejects(guest.write("",view.sha,calendar));
  await assert.rejects(editor.manage(member,"list",{},view.sha));
  await assert.rejects(admin.write(pat,current.sha,calendar),{code:"conflict"});
  const removed = await admin.manage(pat,"remove",{id:t.memberId},view.sha);
  assert.equal(removed.members.length,0);
  await assert.rejects(editor.write(member,view.sha,calendar),{code:"auth"});
  assert.equal((await guest.read()).sha,view.sha);
  assert.ok(!t.gitCalls.some(([method])=>method==="write"));
  t.checkRequests();
});

test("团队服务超时、返回网页或报告冲突时不把修改回写到旧仓库",async()=>{
  const t = fixture(), admin = await activate(t), editor = t.client();
  await t.login(editor);
  await editor.verify(member);
  const view = await editor.read(member);
  for (const failure of [null,()=>new Response("unexpected html "+member),()=>Response.json({ok:false,code:"conflict"})]) {
    t.hooks.offline = !failure;
    t.hooks.response = failure;
    for (const [remote,key] of [[admin,pat],[editor,member]])
      await assert.rejects(remote.write(key,view.sha,view.calendar),e=>!e.message.includes(member)&&!e.message.includes(pat));
  }
  assert.ok(!t.gitCalls.some(([method])=>method==="write"));
  t.checkRequests();
});

test("只有完成身份校验与云端读取才切换权限，撤销后自动保存退回只读",async()=>{
  const t = fixture(), failures = [];
  const makeSaver = runInNewContext(script("cloud-saver")+"\ncreateCloudSaver",{setTimeout,clearTimeout});
  const start = () => makeSaver(t.client(), {synced(){},failed:e=>failures.push(e.code)});
  const admin = start(), user = start();
  assert.equal(user.role,"viewer");
  assert.equal(user.enqueue(calendar),false);
  await assert.rejects(user.connect(member),{code:"auth"});
  assert.equal(user.role,"viewer");
  admin.bind((await admin.connect(pat)).sha);
  assert.equal(admin.role,"owner");
  const added = await admin.manage("add",params);
  user.bind((await t.login(user)).sha);
  assert.equal(user.role,"editor");
  await assert.rejects(user.manage("list"));
  await admin.manage("remove",{id:added.members[0].id});
  assert.equal(user.enqueue(calendar),true);
  await user.flush();
  assert.deepEqual(failures,["auth"]);
  assert.equal(user.role,"viewer");
  assert.equal(user.enqueue(calendar),false);
  assert.equal((await admin.read()).sha,sha);
  t.checkRequests();
});

test("缺少成员身份或版本的响应不能赋予编辑权限",async()=>{
  const t = fixture(), user = t.client();
  for (const data of [
    {active:true,calendar,sha},
    {active:true,calendar,sha,role:"owner"},
    {active:true,calendar,role:"editor"},
    {active:true,calendar:{},sha,role:"editor"},
    {active:false,role:"editor"}
  ]) {
    t.hooks.response = ()=>Response.json({ok:true,...data});
    await assert.rejects(user.read(member));
    await assert.rejects(user.verifyCode(params.email,"01234567",member));
  }
  assert.equal(t.gitCalls.length,0);
  t.checkRequests();
});

test("请求验证码时规范化邮箱，非法邮箱、错误位数和非成员凭据不发送",async()=>{
  const t = fixture(), user = t.client();
  await assert.rejects(user.requestCode("not an email"),{code:"email"});
  await assert.rejects(user.verifyCode(params.email,"1234567",member),{code:"expired"});
  await assert.rejects(user.verifyCode(params.email,"12345678",pat),{code:"auth"});
  await assert.rejects(user.logout(pat),{code:"auth"});
  assert.equal(t.requests.length,0);
  t.hooks.response = ()=>Response.json({ok:true,active:true});
  await user.requestCode("  EDITOR@CONOL.AI ");
  assert.deepEqual(JSON.parse(t.requests[0].options.body),{action:"requestCode",email:params.email});
  t.checkRequests();
});

test("排期内误贴授权信息时不发出网络请求，管理请求不得携带 GitHub 令牌",async()=>{
  const t = fixture(), admin = t.client();
  for (const key of [member,pat]) {
    const copy = structuredClone(calendar);
    copy.days[0].notes.push(key);
    await assert.rejects(admin.write(pat,sha,copy), {code:"invalid"});
  }
  assert.equal(t.requests.length,0);
  await assert.rejects(admin.manage(pat,"add",{email:pat+"@conol.ai"},sha), {code:"invalid"});
  t.checkRequests();
});
