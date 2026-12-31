import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
function section(start, end) {
  const from = html.indexOf(start), to = html.indexOf(end, from);
  assert.ok(from >= 0 && to > from, "Missing calendar code: " + start);
  return html.slice(from, to);
}
const source = [
  section('<script id="cloud-saver">', "</script>").replace(/^<script[^>]*>/, ""),
  section("let lastSnapshot =", "const labelIcons ="),
  section("let loadId =", "function updateDate()"),
  "({loadCalendar, resumeEditor, saveData, saver, REMEMBER_KEY, CACHE_KEY})"
].join("\n");
const base = "a".repeat(40), next = "b".repeat(40);
const grant = "device:00000000-0000-4000-8000-000000000001";
const plan = title => ({ days: [{ date: "2027-01-01", title }] });
const snapshot = { sha: base, calendar: plan("原排期") };
const failure = code => Object.assign(new Error(code), { code });

// Run the page's real startup, edit and storage event handlers without a browser or network.
function fixture({ hash = "", verify, read } = {}) {
  const store = new Map(), nodes = new Map(), events = {};
  const calls = [], writes = [], removed = [];
  const get = key => store.get(key) ?? null;
  const window = {
    indexedDB: {}, crypto: { subtle: {}, randomUUID() {} },
    addEventListener(type, fn) { events[type] = fn; }
  };
  window.self = window.top = window;
  const remote = {
    async verify(token) { calls.push("verify"); await verify?.(token); },
    async read(token) {
      calls.push(token ? "authorized" : "public");
      return read ? read(token) : snapshot;
    },
    async write(token, sha, calendar) {
      writes.push([token, sha, calendar.days[0].title]);
      return { sha: next, calendar };
    }
  };
  const page = {
    window, document: { querySelector: () => null }, location: { hash }, history: { replaceState() {} },
    cloudEnabled: true, shared: false, local: false, unsaved: false, drag: false, taskDrafts: new Map(),
    DATA_KEY: "draft", DEFAULT_DATA: plan("默认"), cloneData: structuredClone, normalizeCalendar: structuredClone,
    localStorage: { setItem: store.set.bind(store), removeItem: store.delete.bind(store) },
    read: get, write: (key, value) => store.set(key, value),
    $(id) {
      if (!nodes.has(id)) nodes.set(id, { dataset: {}, value: "" });
      return nodes.get(id);
    },
    dateText: String, isPost: () => true, findDay: () => null, decodeShare: async () => plan("快照"),
    showMessage() {}, refreshData() {}, setTimeout() {}, clearTimeout() {},
    createCalendarRemote: () => remote,
    createDeviceAuth: () => ({
      async load(id) { calls.push("load"); return id === grant ? "mock-editor" : null; },
      async remove(id) { removed.push(id); }
    })
  };
  const app = runInNewContext(source, page);
  store.set(app.REMEMBER_KEY, grant);
  store.set(app.CACHE_KEY, JSON.stringify(snapshot));
  function edit(title, imported = false) {
    page.data.days[0].title = title;
    assert.equal(app.saveData(imported), true);
  }
  function logout() {
    store.delete(app.REMEMBER_KEY);
    events.storage({ key: app.REMEMBER_KEY, oldValue: grant, newValue: null });
  }
  return { ...app, calls, writes, removed, store, edit, logout };
}

test("信任的浏览器优先授权读取，不自动发布以前的本机草稿", async () => {
  const t = fixture();
  const previous = JSON.stringify(plan("本机草稿"));
  t.store.set("draft", previous);
  await t.loadCalendar();
  assert.deepEqual(t.calls, ["load", "verify", "authorized"]);
  assert.equal(t.saver.connected, true);
  await t.saver.flush();
  assert.deepEqual(t.writes, []);
  assert.equal(t.store.get("draft"), previous);
});

test("打开链接立即编辑，授权后按相同版本仅同步最后一次修改", async () => {
  const t = fixture();
  const opening = t.loadCalendar();
  t.edit("第一次");
  t.edit("第二次");
  await opening;
  await t.saver.flush();
  assert.deepEqual(t.writes, [["mock-editor", base, "第二次"]]);
  assert.equal(t.store.has("draft"), false);
});

test("连接期间云端版本已变化，保留本机修改且不覆盖云端", async () => {
  const t = fixture({ read: () => ({ sha: next, calendar: plan("云端新稿") }) });
  const opening = t.loadCalendar();
  t.edit("本机新稿");
  await opening;
  await t.saver.flush();
  assert.deepEqual(t.writes, []);
  assert.equal(JSON.parse(t.store.get("draft")).days[0].title, "本机新稿");
});

test("导入和分享快照中的修改保持本地，分享链接不读取授权", async () => {
  for (const hash of ["", "#data=sample"]) {
    const t = fixture({ hash });
    const opening = t.loadCalendar();
    if (!hash) t.edit("导入内容", true);
    await opening;
    t.edit("继续编辑");
    await t.saver.flush();
    assert.deepEqual(t.writes, []);
    if (hash) assert.deepEqual(t.calls, []);
    assert.equal(JSON.parse(t.store.get("draft"))._cloudBase, null);
  }
});

test("授权中断且匿名读取返回权限错误，重连仍可使用本机授权", async () => {
  let offline = true;
  const t = fixture({
    verify() { if (offline) throw failure("network"); },
    read(token) { if (!token) throw failure("auth"); return snapshot; }
  });
  await t.loadCalendar();
  assert.deepEqual(t.calls, ["load", "verify", "public"]);
  assert.equal(t.store.get(t.REMEMBER_KEY), grant);
  assert.deepEqual(t.removed, []);
  offline = false;
  assert.equal(await t.resumeEditor(), true);
  assert.equal(t.saver.connected, true);
});

test("匿名备用副本不能覆盖带版本的缓存，重连可补发同版本的编辑", async () => {
  let offline = true;
  const t = fixture({
    verify() { if (offline) throw failure("network"); },
    read: token => token ? snapshot : { sha: null, mirror: true, calendar: plan("旧副本") }
  });
  await t.loadCalendar();
  assert.equal(t.saver.sha, base);
  t.edit("等待恢复");
  offline = false;
  await t.resumeEditor();
  await t.saver.flush();
  assert.deepEqual(t.writes, [["mock-editor", base, "等待恢复"]]);
});

test("另一标签页断开授权时，取消正在恢复的登录和待发送修改", async () => {
  for (const duringRestore of [true, false]) {
    const t = fixture();
    const opening = t.loadCalendar();
    if (!duringRestore) await opening;
    t.edit("保留在本机");
    if (!duringRestore) assert.equal(t.saver.busy, true);
    t.logout();
    await opening;
    await t.saver.flush();
    assert.equal(t.saver.connected, false);
    assert.deepEqual(t.writes, []);
    assert.equal(JSON.parse(t.store.get("draft")).days[0].title, "保留在本机");
  }
});
