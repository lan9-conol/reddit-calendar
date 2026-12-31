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
  section("async function pairingCode()", "async function manageMembers("),
  "({loadCalendar, resumeEditor, pullCloud, pairingCode, canEdit, saveData, saver, REMEMBER_KEY, CACHE_KEY, PENDING_KEY, MEMBER_KEY})"
].join("\n");
const base = "a".repeat(40), next = "b".repeat(40);
const grant = "device:00000000-0000-4000-8000-000000000001";
const memberToken = "rcm." + "b".repeat(64);
const isMemberToken = value => /^rcm\.[a-f0-9]{64}$/.test(value);
const plan = title => ({ days: [{ date: "2027-01-01", title }] });
const snapshot = { sha: base, calendar: plan("原排期") };
const failure = code => Object.assign(new Error(code), { code });

// Run the page's real startup, edit and storage event handlers without a browser or network.
function fixture({ hash = "", verify, read, role = "owner" } = {}) {
  const store = new Map(), nodes = new Map(), events = {};
  const credentials = new Map();
  const calls = [], writes = [], removed = [];
  const get = key => store.get(key) ?? null;
  const window = {
    indexedDB: {}, crypto: {
      subtle: {}, randomUUID: () => "00000000-0000-4000-8000-000000000002",
      getRandomValues: bytes => bytes.fill(0xbb)
    },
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
    window, crypto: window.crypto, document: { querySelector: () => null }, location: { hash }, history: { replaceState() {} },
    cloudEnabled: true, shared: false, local: false, unsaved: false, drag: false, taskDrafts: new Map(),
    DATA_KEY: "draft", DEFAULT_DATA: plan("默认"), cloneData: structuredClone, normalizeCalendar: structuredClone,
    localStorage: { getItem: get, setItem: store.set.bind(store), removeItem: store.delete.bind(store) },
    read: get, write: (key, value) => store.set(key, value),
    $(id) {
      if (!nodes.has(id)) nodes.set(id, { dataset: {}, value: "" });
      return nodes.get(id);
    },
    dateText: String, isPost: () => true, findDay: () => null, decodeShare: async () => plan("快照"),
    showMessage() {}, refreshData() {}, setTimeout() {}, clearTimeout() {}, toast() {},
    createCalendarRemote: () => remote, createTeamRemote: git => git,
    applyEditAccess() {}, isMemberToken, memberId: () => "c".repeat(32),
    teamHex: bytes => Buffer.from(bytes).toString("hex"),
    createDeviceAuth: () => ({
      async load(id) { calls.push("load"); return credentials.get(id) ?? null; },
      async save(id, token) { credentials.set(id, token); },
      async remove(id) { removed.push(id); credentials.delete(id); }
    })
  };
  const app = runInNewContext(source, page);
  if (role !== "guest") {
    store.set(app.REMEMBER_KEY, grant);
    credentials.set(grant, role === "owner" ? "mock-editor" : memberToken);
    if (role === "member") store.set(app.MEMBER_KEY, grant);
  }
  store.set(app.CACHE_KEY, JSON.stringify(snapshot));
  function edit(title, imported = false) {
    assert.ok(app.canEdit(), "编辑前应有编辑权限");
    page.data.days[0].title = title;
    assert.equal(app.saveData(imported), true);
  }
  function logout() {
    store.delete(app.REMEMBER_KEY);
    events.storage({ key: app.REMEMBER_KEY, oldValue: grant, newValue: null });
  }
  return { ...app, calls, writes, removed, store, credentials, edit, logout };
}

test("信任的浏览器优先授权读取，不自动发布以前的本机草稿", async () => {
  const t = fixture();
  const previous = JSON.stringify(plan("本机草稿"));
  t.store.set("draft", previous);
  await t.loadCalendar();
  assert.deepEqual(t.calls, ["load", "verify", "authorized"]);
  assert.equal(t.saver.connected, true);
  assert.equal(t.saver.role, "owner");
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

test("已授权用户导入的内容只存本机，后续修改不自动发布", async () => {
  const t = fixture();
  await t.loadCalendar();
  t.edit("导入内容", true);
  t.edit("继续编辑");
  await t.saver.flush();
  assert.deepEqual(t.writes, []);
  assert.equal(JSON.parse(t.store.get("draft"))._cloudBase, null);
});

test("访客原链接和分享快照只读，快照不读取已有授权", async () => {
  for (const options of [{ role: "guest" }, { role: "guest", hash: "#data=sample" }, { hash: "#data=sample" }]) {
    const t = fixture(options);
    await t.loadCalendar();
    assert.ok(!t.canEdit());
    assert.equal(t.saver.connected, false);
    assert.equal(t.saver.role, "viewer");
    assert.deepEqual(t.calls, options.hash ? [] : ["public"]);
    assert.equal(t.saveData(), false);
    assert.equal(t.store.has("draft"), false);
    await t.saver.flush();
    assert.deepEqual(t.writes, []);
  }
});

test("申请未获批准时保留配对凭据，批准后重开自动恢复编辑权限", async () => {
  let approved = false;
  const t = fixture({
    role: "guest",
    read(token) {
      if (token && (!approved || token !== memberToken)) throw failure("auth");
      return snapshot;
    }
  });
  await t.loadCalendar();
  assert.equal(await t.pairingCode(), "c".repeat(32));
  const pending = t.store.get(t.PENDING_KEY);
  assert.ok(pending);
  assert.equal(t.credentials.get(pending), memberToken);
  assert.ok(!JSON.stringify([...t.store]).includes(memberToken));
  await t.loadCalendar();
  assert.ok(!t.canEdit());
  assert.equal(t.saver.connected, false);
  assert.equal(t.store.get(t.PENDING_KEY), pending);
  assert.equal(t.credentials.get(pending), memberToken);
  assert.equal(t.store.has(t.REMEMBER_KEY), false);
  assert.deepEqual(t.writes, []);

  approved = true;
  const opening = t.loadCalendar();
  assert.ok(!t.canEdit(), "申请者必须先等待云端验证");
  await opening;
  const active = t.store.get(t.REMEMBER_KEY);
  assert.ok(active);
  assert.equal(t.store.get(t.MEMBER_KEY), active);
  assert.equal(t.store.has(t.PENDING_KEY), false);
  assert.equal(t.credentials.get(active), memberToken);
  assert.ok(t.saver.connected && t.canEdit());
  assert.equal(t.saver.role, "editor");
  assert.deepEqual(t.writes, []);
  t.edit("成员修改");
  await t.saver.flush();
  assert.deepEqual(t.writes, [[memberToken, base, "成员修改"]]);
});

test("成员离线重开时保留配对信息，缓存不能代替权限验证", async () => {
  const t = fixture({ role: "member", read() { throw failure("network"); } });
  await t.loadCalendar();
  assert.ok(!t.canEdit());
  assert.equal(t.saveData(), false);
  assert.equal(t.store.get(t.REMEMBER_KEY), grant);
  assert.equal(t.store.get(t.MEMBER_KEY), grant);
  assert.deepEqual(t.removed, []);
  assert.deepEqual(t.writes, []);
});

test("成员恢复期间只读，管理员移除后立即失去编辑权限", async () => {
  let revoked = false;
  const t = fixture({
    role: "member",
    read(token) {
      if (token && revoked) throw failure("auth");
      return snapshot;
    }
  });
  const opening = t.loadCalendar();
  assert.ok(!t.canEdit(), "成员不能仅凭缓存编辑");
  await opening;
  assert.ok(t.saver.connected && t.canEdit());
  revoked = true;
  await t.pullCloud();
  assert.ok(!t.canEdit());
  assert.equal(t.saver.connected, false);
  assert.equal(t.saver.role, "viewer");
  assert.equal(t.store.has(t.REMEMBER_KEY), false);
  assert.equal(t.store.has(t.MEMBER_KEY), false);
  assert.equal(t.saveData(), false);
  await t.saver.flush();
  assert.deepEqual(t.writes, []);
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
  offline = false;
  const reconnecting = t.resumeEditor();
  t.edit("等待恢复");
  await reconnecting;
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
