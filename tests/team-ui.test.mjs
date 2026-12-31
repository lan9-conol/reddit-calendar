import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const source = html.match(/<script id="team-ui">([\s\S]*?)<\/script>/)[1];
const code = "1234567890abcdef".repeat(2);
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the page's handlers without a browser, network or stored credentials.
function fixture(role = "viewer") {
  const state = {role, enabled:true, confirmed:false};
  const calls = [];
  function element() {
    return {
      hidden:true, open:false, value:"", children:[],
      set innerHTML(_) { assert.fail("成员信息应作为纯文本显示"); },
      setAttribute(k,v) { this[k] = v; },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      querySelectorAll() { return []; },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); },
      reset() { $("teamId").value = $("teamName").value = ""; }
    };
  }
  const nodes = new Map(Array.from(html.matchAll(/\bid="((?:member|team)\w+)"/g), m => [m[1],element()]));
  const $ = id => nodes.get(id);
  const dialog = $("teamDialog");
  const api = {
    role: () => state.role, enabled: () => state.enabled,
    async code() { calls.push("code"); return code; },
    async check() { calls.push("check"); return false; },
    ownerLogin() { assert.equal(dialog.open,false); calls.push("login"); },
    signOut() { calls.push("logout"); state.role = "viewer"; },
    async list() { calls.push("list"); return {members:[],active:false}; },
    async add(id,name) {
      calls.push(["add",id,name]);
      return {members:[{id,name,addedAt:"2027-01-01"}],active:true};
    },
    async remove(id) { calls.push(["remove",id]); return {members:[],active:true}; }
  };
  const update = runInNewContext(source + "\nsetupTeamUI(api)", {
    api, confirm:() => state.confirmed,
    document:{getElementById:$, createElement:element},
    navigator:{clipboard:{async writeText(value) { state.clipboard = value; }}}
  });
  const open = () => $("memberBtn").onclick();
  const submit = () => $("teamForm").onsubmit({preventDefault() {}});
  return {state, calls, api, $, dialog, open, submit, update};
}

test("申请编辑由访客主动触发，可复制完整识别码，获批后切换权限并可退出", async () => {
  const {state,calls,api,$,dialog,open,update} = fixture();
  assert.equal($("memberLabel").textContent,"申请编辑");
  open();
  update();
  assert.deepEqual(calls,[]);
  await $("teamGenerate").onclick();
  update();
  assert.equal($("teamCode").textContent.replaceAll("-",""),code);
  await $("teamCopy").onclick();
  assert.equal(state.clipboard,code);
  await $("teamCheck").onclick();
  assert.match($("teamStatus").textContent,/尚未获授权/);
  api.check = async () => { state.role = "editor"; update(); return true; };
  await $("teamCheck").onclick();
  assert.ok(dialog.open && $("teamViewer").hidden && !$("teamEditor").hidden);
  assert.equal($("memberLabel").textContent,"我的权限");
  assert.equal($("teamCode").textContent,"");
  await $("teamSignOut").onclick();
  assert.ok(!dialog.open && $("teamEditor").hidden);
  open();
  await $("teamLogin").onclick();
  assert.deepEqual(calls,["code","check","logout","login"]);
});

test("管理成员仅在打开时读取名单，保留未提交输入，校验备注和识别码，移除前确认", async () => {
  const {state,calls,$,open,submit,update,dialog} = fixture("owner");
  assert.equal($("memberLabel").textContent,"管理成员");
  update();
  assert.deepEqual(calls,[]);
  open();
  await tick();
  assert.equal($("teamEmpty").hidden,false);
  assert.match($("teamHint").textContent,/首次添加/);
  const name = "<b>协作者</b>";
  $("teamName").value = name;
  $("teamId").value = "abc";
  update();
  assert.equal($("teamName").value,name);
  submit();
  assert.equal($("teamError").hidden,false);
  $("teamId").value = code.match(/.{8}/g).join(" - ").toUpperCase();
  $("teamName").value = "a".repeat(25);
  submit();
  assert.deepEqual(calls,["list"]);
  $("teamName").value = "  " + name;
  submit();
  submit();
  await tick();
  assert.equal($("teamError").hidden,true);
  const [member,remove] = $("teamList").children[0].children;
  assert.equal(member.textContent,name);
  remove.onclick();
  assert.deepEqual(calls,["list",["add",code,name]]);
  state.confirmed = true;
  remove.onclick();
  await tick();
  assert.deepEqual(calls.at(-1),["remove",code]);
  assert.equal($("teamList").children.length,0);
  dialog.close();
  assert.equal($("teamName").value,"");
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
  resolve({members:[{id:code,name:"内部备注"}],active:true});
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
