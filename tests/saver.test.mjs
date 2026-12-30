import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const script = html.match(/<script id="cloud-saver">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, "Missing script #cloud-saver");

const initial = "a".repeat(40), latest = "b".repeat(40);
const token = "mock-editor";
const plan = n => ({ days: [{ title: "稿件 " + n }], weeklyEdit: { 1: [{ t: "核对 " + n, d: false }] } });
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// Drive timers deterministically, including a debounce expiring while a PUT is in flight.
function fixture(overrides = {}) {
  const timers = new Map(), writes = [], synced = [], failed = [];
  let id = 0;
  const create = runInNewContext(script + "\ncreateCloudSaver", {
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); }
  });
  const remote = {
    async verify(value) { assert.equal(value, token); },
    async read() { return { sha: initial, calendar: plan(0) }; },
    async write(value, sha, calendar) {
      writes.push({ value, sha, calendar: structuredClone(calendar) });
      return { sha: latest, calendar };
    },
    ...overrides
  };
  const saver = create(remote, {
    synced(result, snapshot, pending) { synced.push([result.sha, JSON.parse(snapshot), pending]); },
    failed(error) { failed.push(error); }
  }, 250);
  function tick() {
    assert.equal(timers.size, 1);
    const [{ fn, ms }] = timers.values();
    assert.equal(ms, 250);
    timers.clear();
    return fn();
  }
  async function authorize() {
    const file = await saver.connect(token);
    saver.bind(file.sha);
  }
  return { saver, writes, synced, failed, timers, tick, authorize };
}

test("未授权或缺少数据版本时禁止写入，授权只验证身份和读取云端", async () => {
  const calls = [];
  const { saver, timers, writes } = fixture({
    async verify(value) { calls.push(["verify", value]); },
    async read(value) { calls.push(["read", value]); return { sha: initial, calendar: plan(0) }; }
  });
  saver.bind(initial);
  assert.equal(saver.enqueue(plan(1)), false);
  saver.bind(null);
  const current = await saver.connect(token);
  assert.deepEqual(calls, [["verify", token], ["read", token]]);
  assert.deepEqual(current, { sha: initial, calendar: plan(0) });
  assert.equal(saver.connected, true);
  assert.equal(saver.enqueue(plan(1)), false);
  saver.bind(current.sha);
  assert.equal(saver.busy, false);
  saver.disconnect();
  assert.equal(saver.connected, false);
  assert.equal(saver.enqueue(plan(2)), false);
  await saver.flush();
  assert.equal(timers.size, 0);
  assert.equal(writes.length, 0);
});

test("授权失败或只读镜像缺少版本时不启用同步", async () => {
  for (const overrides of [
    { async verify() { throw new Error("wrong account"); } },
    { async read() { throw new Error("offline"); } },
    { async read() { return { sha: null, mirror: true, calendar: plan(0) }; } }
  ]) {
    const { saver, writes } = fixture(overrides);
    saver.bind(initial);
    await assert.rejects(saver.connect(token));
    assert.equal(saver.connected, false);
    assert.equal(saver.enqueue(plan(1)), false);
    assert.equal(writes.length, 0);
  }
});

test("短时间连续修改只提交最后一次快照，提交前不能改绑版本", async () => {
  const { authorize, saver, tick, writes, synced, timers } = fixture();
  await authorize();
  const draft = plan(3);
  for (const item of [plan(1), plan(2), draft]) assert.equal(saver.enqueue(item), true);
  draft.days[0].title = "尚未保存的输入";
  assert.equal(saver.busy, true);
  assert.throws(() => saver.bind(latest));
  await tick();
  assert.deepEqual(writes, [{ value: token, sha: initial, calendar: plan(3) }]);
  assert.deepEqual(synced, [[latest, plan(3), false]]);
  assert.equal(saver.sha, latest);
  assert.equal(saver.busy, false);
  assert.equal(timers.size, 0);
});

test("上一笔写入完成前不并发，后续编辑用返回的新 SHA 继续写入", async () => {
  const first = deferred(), requests = [];
  const final = "c".repeat(40);
  const { authorize, saver, tick, synced, timers } = fixture({
    async write(value, sha, calendar) {
      requests.push([value, sha, structuredClone(calendar)]);
      if (requests.length === 1) return first.promise;
      return { sha: final, calendar };
    }
  });
  await authorize();
  saver.enqueue(plan(1));
  const draining = saver.flush();
  assert.equal(timers.size, 0);
  assert.throws(() => saver.bind(latest));
  saver.enqueue(plan(2));
  saver.enqueue(plan(3));
  await tick();
  assert.equal(saver.busy, true);
  assert.deepEqual(requests, [[token, initial, plan(1)]]);
  first.resolve({ sha: latest, calendar: plan(1) });
  await draining;
  assert.deepEqual(requests, [[token, initial, plan(1)], [token, latest, plan(3)]]);
  assert.deepEqual(synced, [[latest, plan(1), true], [final, plan(3), false]]);
  assert.equal(saver.sha, final);
  assert.equal(saver.busy, false);
});

for (const code of ["conflict", "auth", "network", "error"]) {
  test("写入失败时停写并保留最新本机草稿 · " + code, async () => {
    const first = deferred(), requests = [];
    const problem = Object.assign(new Error(code), { code });
    const { authorize, saver, synced, failed, timers } = fixture({
      async write(value, sha, calendar) {
        requests.push([sha, structuredClone(calendar)]);
        return first.promise;
      }
    });
    await authorize();
    saver.enqueue(plan(1));
    const draining = saver.flush();
    const draft = plan(2);
    assert.equal(saver.enqueue(draft), true);
    first.reject(problem);
    await draining;
    // Local drafts are owned by the caller. A failed PUT must never acknowledge or retry them.
    assert.deepEqual(draft, plan(2));
    assert.deepEqual(synced, []);
    assert.deepEqual(failed, [problem]);
    assert.equal(saver.error, problem);
    assert.equal(saver.sha, initial);
    assert.equal(saver.connected, code !== "auth");
    assert.equal(saver.busy, false);
    assert.equal(saver.enqueue(plan(3)), false);
    for (const { fn } of timers.values()) await fn();
    await saver.flush();
    assert.deepEqual(requests, [[initial, plan(1)]]);
  });
}
