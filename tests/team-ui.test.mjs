import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const source = html.match(/<script id="team-ui">([\s\S]*?)<\/script>/)[1];
const memberId = "1234567890abcdef".repeat(2);
const address = "alice@example.com";
const code = "01234567";
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the page's handlers without a browser, network or stored credentials.
function fixture(role = "viewer") {
  const state = {role, enabled:true, confirmed:false};
  const calls = [], timers = new Set();
  let now = 1000;
  function advance(seconds) {
    now += seconds * 1000;
    for (const callback of timers) callback();
  }
  function element() {
    return {
      hidden:true, open:false, value:"", children:[],
      set innerHTML(_) { assert.fail("成员信息应作为纯文本显示"); },
      setAttribute(k,v) { this[k] = v; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      querySelectorAll() { return [$("teamEmail"),$("teamCode"),$("teamSubmit"),$("teamResend"),$("teamSwitch")]; },
      focus() { state.focus = this; },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); },
      reset() { $("teamAddEmail").value = ""; }
    };
  }
  const nodes = new Map(Array.from(html.matchAll(/\bid="((?:member|team)\w+)"/g), m => [m[1],element()]));
  const $ = id => nodes.get(id);
  const dialog = $("teamDialog");
  const api = {
    role: () => state.role, enabled: () => state.enabled,
    async requestCode(email) { calls.push(["send",email]); },
    async verifyCode(email,digits) {
      calls.push(["verify",email,digits]);
      if (digits !== code) throw new Error("验证码错误");
      state.role = "editor";
      update();
      return true;
    },
    ownerLogin() { assert.equal(dialog.open,false); calls.push("login"); },
    signOut() { calls.push("logout"); state.role = "viewer"; },
    async list() { calls.push("list"); return {members:[],active:false}; },
    async add(email) {
      calls.push(["add",email]);
      return {members:[{id:memberId,email,addedAt:"2027-01-01"}],active:true};
    },
    async remove(id) { calls.push(["remove",id]); return {members:[],active:true}; }
  };
  const update = runInNewContext(source + "\nsetupTeamUI(api)", {
    api, confirm:() => state.confirmed,
    document:{getElementById:$, createElement:element},
    Date:class extends Date { static now() { return now; } },
    setInterval(fn) { timers.add(fn); return fn; },
    clearInterval(fn) { timers.delete(fn); }
  });
  const open = () => $("memberBtn").onclick();
  const submit = () => $("teamForm").onsubmit({preventDefault() {}});
  const login = () => $("teamViewer").onsubmit({preventDefault() {}});
  return {state, calls, api, $, dialog, open, submit, login, update, advance, timers};
}

test("成员主动请求邮箱验证码，验证前只读，登录后切换权限，退出清空输入", async () => {
  const {calls,$,dialog,open,update,login,timers} = fixture();
  assert.equal($("memberLabel").textContent,"成员登录");
  open();
  assert.equal($("teamSubmit").textContent,"发送验证码");
  assert.ok($("teamCode").disabled);
  $("teamEmail").value = "xxx";
  await login();
  assert.equal($("teamError").hidden,false);
  update();
  assert.deepEqual(calls,[]);
  $("teamEmail").value = " Alice@EXAMPLE.com ";
  await login();
  update();
  assert.ok($("teamEmail").readOnly && !$("teamVerifier").hidden);
  assert.equal($("teamEmail").value,address);
  assert.equal($("teamSubmit").textContent,"登录并自动同步");
  $("teamCode").value = "123A";
  await login();
  assert.deepEqual(calls,[["send",address]]);
  $("teamCode").value = "00000000";
  await login();
  assert.equal($("teamError").textContent,"验证码错误");
  assert.ok($("teamEditor").hidden && !$("teamCode").disabled);
  $("teamCode").value = code;
  await login();
  assert.deepEqual(calls.at(-1),["verify",address,code]);
  assert.ok(dialog.open && $("teamViewer").hidden && !$("teamEditor").hidden);
  assert.equal($("memberLabel").textContent,"我的权限");
  assert.equal($("teamCode").value,"");
  assert.equal($("teamEmail").value,"");
  assert.equal(timers.size,0);
  await $("teamSignOut").onclick();
  assert.ok(!dialog.open && $("teamEditor").hidden);
  open();
  await $("teamLogin").onclick();
  assert.deepEqual(calls.slice(-2),["logout","login"]);
});

test("发送中不能重复提交，60 秒后允许重发，切换邮箱或关窗时停止倒计时", async () => {
  const {calls,api,$,dialog,open,login,advance,timers,update} = fixture();
  open();
  $("teamEmail").value = address;
  const first = login();
  assert.ok($("teamSubmit").disabled);
  await login();
  await first;
  assert.equal(timers.size,1);
  const resend = $("teamResend");
  assert.match(resend.textContent,/60/);
  advance(59);
  update();
  assert.ok(resend.disabled);
  await resend.onclick();
  assert.deepEqual(calls,[["send",address]]);
  advance(1);
  assert.equal(resend.disabled,false);
  $("teamCode").value = "1234";
  await resend.onclick();
  assert.deepEqual(calls,[["send",address],["send",address]]);
  assert.equal($("teamCode").value,"");
  assert.ok(resend.disabled && timers.size === 1);
  $("teamSwitch").onclick();
  assert.ok(!$("teamEmail").readOnly && $("teamVerifier").hidden && timers.size === 0);
  $("teamEmail").value = "bob@example.com";
  await login();
  assert.deepEqual(calls.at(-1),["send","bob@example.com"]);
  dialog.close();
  assert.equal(timers.size,0);
  open();
  assert.equal($("teamEmail").value,"");
  let resolve;
  api.requestCode = () => new Promise(done => { resolve = done; });
  $("teamEmail").value = address;
  const pending = login();
  dialog.close();
  open();
  resolve();
  await pending;
  assert.ok($("teamVerifier").hidden && timers.size === 0);
});

test("发送失败后可重试，自动恢复管理员身份时清空邮箱与计时器", async () => {
  const {state,api,calls,$,login,open,update,timers} = fixture();
  open();
  $("teamEmail").value = address;
  const request = api.requestCode;
  api.requestCode = async () => { throw new Error("发送失败"); };
  await login();
  assert.equal($("teamError").textContent,"发送失败");
  assert.ok(!$("teamSubmit").disabled && $("teamVerifier").hidden && timers.size === 0);
  api.requestCode = request;
  await login();
  assert.equal(timers.size,1);
  state.role = "owner";
  update();
  assert.equal($("memberLabel").textContent,"管理成员");
  assert.ok($("teamViewer").hidden && !$("teamOwner").hidden && timers.size === 0);
  assert.equal($("teamEmail").value,"");
  assert.deepEqual(calls,[["send",address]]);
  await $("teamRetry").onclick();
  assert.deepEqual(calls.at(-1),"list");
});

test("管理成员仅在打开时读取名单，保留未提交输入，校验邮箱，移除前确认", async () => {
  const {state,calls,$,open,submit,update,dialog} = fixture("owner");
  assert.equal($("memberLabel").textContent,"管理成员");
  update();
  assert.deepEqual(calls,[]);
  open();
  await tick();
  assert.equal($("teamEmpty").hidden,false);
  assert.match($("teamHint").textContent,/首次添加/);
  $("teamAddEmail").value = "abc";
  update();
  assert.equal($("teamAddEmail").value,"abc");
  submit();
  assert.equal($("teamError").hidden,false);
  assert.deepEqual(calls,["list"]);
  $("teamAddEmail").value = "  " + address.toUpperCase();
  submit();
  submit();
  await tick();
  assert.equal($("teamError").hidden,true);
  const [member,remove] = $("teamList").children[0].children;
  assert.equal(member.textContent,address);
  assert.match(member.children[0].textContent,/添加/);
  remove.onclick();
  assert.deepEqual(calls,["list",["add",address]]);
  state.confirmed = true;
  remove.onclick();
  await tick();
  assert.deepEqual(calls.at(-1),["remove",memberId]);
  assert.equal($("teamList").children.length,0);
  dialog.close();
  assert.equal($("teamAddEmail").value,"");
});

test("旧版记录可按原有 ID 移除，不显示旧的成员申请入口", async () => {
  const {state,calls,api,$,open} = fixture("owner");
  const name = "<b>协作者</b>";
  api.list = async () => ({members:[{id:memberId,name}],active:true});
  open();
  await tick();
  const [member,remove] = $("teamList").children[0].children;
  assert.equal(member.textContent,name);
  assert.match(member.children[0].textContent,/旧版授权/);
  state.confirmed = true;
  remove.onclick();
  await tick();
  assert.deepEqual(calls,[["remove",memberId]]);
  assert.doesNotMatch(html.match(/<dialog id="teamDialog"[\s\S]*?<\/dialog>/)[0],/识别码/);
});

test("加载成员失败可重试，身份切换后忽略旧请求，停用协作时隐藏入口", async () => {
  const {state,api,$,open,dialog,update} = fixture("owner");
  api.list = async () => { throw new Error("连接失败"); };
  open();
  await tick();
  assert.equal($("teamError").textContent,"连接失败");
  assert.equal($("teamRetry").hidden,false);
  let resolve;
  api.list = () => new Promise(done => { resolve = done; });
  const loading = $("teamRetry").onclick();
  state.role = "viewer";
  update();
  assert.ok(!dialog.open);
  open();
  resolve({members:[{id:memberId,email:address}],active:true});
  await loading;
  assert.equal($("teamList").children.length,0);
  assert.ok($("teamOwner").hidden && !$("teamViewer").hidden);
  state.enabled = false;
  update();
  assert.ok($("memberBtn").hidden && !dialog.open);
});

test("背景刷新不打断编辑，撤销权限时关闭日期调整，保留待办和原稿查看", () => {
  let writable = true, redraws = 0;
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id,{ close() { this.open = false; }, querySelector:() => null });
    return nodes.get(id);
  };
  const ctx = {
    $, canEdit:() => writable, editing:true, document:{body:{classList:{toggle() {}}}},
    taskDrafts:new Map([[1,"正在输入"]]), tasks:() => [{d:true,t:"已完成"}],
    selectedDate:"2027-01-01", findDay:() => true, openDay:(_,edit) => { $("editDayForm").hidden = !edit; },
    renderSuggestions() {}, icon:String, esc:String, stopMoving() {}, renderHeading() {}, renderControls() {},
    renderCalendar() { redraws++; }
  };
  const access = html.slice(html.indexOf("function renderTasks()"),html.indexOf("function render()"));
  const update = runInNewContext(access + "\nfunction renderPlan() { renderTasks(); }\napplyEditAccess",ctx);
  update();
  $("rangeDialog").open = $("dayDialog").open = true;
  update();
  assert.equal(redraws,0);
  assert.equal(ctx.taskDrafts.size,1);
  writable = false;
  update();
  assert.ok(!ctx.editing && !$("rangeDialog").open && $("dayDialog").open && $("editDayForm").hidden);
  assert.equal(ctx.taskDrafts.size,0);
  assert.match($("taskList").innerHTML,/已完成/);
  assert.doesNotMatch($("taskList").innerHTML,/contenteditable|删除待办/);
  writable = true;
  update();
  assert.match($("taskList").innerHTML,/contenteditable/);
});
