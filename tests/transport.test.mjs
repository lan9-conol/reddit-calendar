import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const script = id => html.match(new RegExp('<script[^>]*\\bid="' + id + '"[^>]*>([\\s\\S]*?)</script>'))?.[1];
const textContent = script("app-data"), defaults = JSON.parse(textContent);
const document = { getElementById: id => id === "app-data" ? { textContent } : null };
const transport = script("cloud-transport");
assert.ok(transport, "Missing script #cloud-transport");
const createRemote = runInNewContext(script("calendar-core") + "\n" + transport + "\ncreateCalendarRemote", {
  document, URL, structuredClone, AbortController, setTimeout, clearTimeout, TextEncoder, TextDecoder, atob, btoa
});

// All requests below terminate in a local fake. No GitHub credentials or network access.
const token = "github_pat_" + "mock";
const api = "https://api.github.com";
const repo = api + "/repos/lan9-conol/reddit-calendar";
const url = repo + "/contents/schedule.json";
const sha = "a".repeat(40), next = "b".repeat(40);
const account = { login: "lan9-conol", id: 320821398 };
const encode = raw => Buffer.from(raw).toString("base64");
const blob = { sha, encoding: "base64", content: encode(textContent).replace(/.{60}/g, "$&\n") };
const http = (status, headers) => new Response("sensitive details " + token, { status, headers });

test("首次在数据分支创建管理员校验摘要，同一摘要不重写，换凭据时核对版本", async () => {
  const calls = [];
  let file;
  const remote = createRemote(async (location, options) => {
    const endpoint = new URL(location);
    calls.push([endpoint.origin + endpoint.pathname, options.method, options.headers.Authorization]);
    if (options.method === "GET") return file ? Response.json(file) : http(404);
    const body = JSON.parse(options.body);
    file = {sha, content:body.content.replace(/.{60}/g, "$&\n")};
    calls.at(-1).push(body);
    return Response.json({content:file});
  });
  await assert.rejects(remote.proveOwner(token,"bad"), {code:"invalid"});
  for (const value of ["1","1","2"]) await remote.proveOwner(token,value.repeat(64));
  assert.deepEqual(calls.map(row=>row[1]),["GET","PUT","GET","GET","PUT"]);
  assert.ok(calls.every(row=>row[0] === repo + "/contents/team-owner.json" && row[2] === "Bearer " + token));
  for (const [i, value] of [[1,"1"],[4,"2"]]) {
    const body = calls[i][3];
    assert.equal(body.branch,"calendar-data");
    assert.equal(body.sha,i === 1 ? undefined : sha);
    assert.deepEqual(JSON.parse(atob(body.content)),{digest:value.repeat(64)});
    assert.ok(!JSON.stringify(body).includes(token));
  }
});

test("未授权用户从指定数据分支读取，不发凭证，不使用过期缓存", async () => {
  const calls = [];
  const remote = createRemote(async (location, options) => {
    calls.push([new URL(location), options]);
    return Response.json(blob);
  });
  const result = await remote.read();
  assert.deepEqual(structuredClone(result), { sha, calendar: defaults });
  const [[endpoint, options]] = calls;
  assert.equal(calls.length, 1);
  assert.equal(endpoint.origin + endpoint.pathname, url);
  assert.equal(endpoint.searchParams.get("ref"), "calendar-data");
  assert.ok(endpoint.searchParams.get("t"));
  assert.equal(options.method, "GET");
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.cache, "no-store");
  assert.equal(options.credentials, "omit");
  assert.equal(options.redirect, "error");
  assert.equal(options.referrerPolicy, "no-referrer");
  assert.ok(options.signal instanceof AbortSignal);
});

test("授权只读身份与仓库权限，错误账号、账户编号或缺少写权限时拒绝", async () => {
  const requests = [];
  let user = account, push = true;
  const remote = createRemote(async (location, options) => {
    requests.push([location, options.method, options.headers.Authorization]);
    return Response.json(location === api + "/user" ? user : { permissions: { push } });
  });
  for (const invalid of ["", "classic", token + "\ninvalid"]) {
    await assert.rejects(remote.verify(invalid), { code: "auth" });
    await assert.rejects(remote.write(invalid, sha, defaults), { code: "auth" });
  }
  assert.equal(requests.length, 0);
  assert.equal(await remote.verify(token), true);
  assert.deepEqual(requests, [
    [api + "/user", "GET", "Bearer " + token],
    [repo, "GET", "Bearer " + token]
  ]);
  user = { ...account, login: "another-account" };
  await assert.rejects(remote.verify(token), { code: "auth" });
  user = { ...account, id: 0 };
  await assert.rejects(remote.verify(token), { code: "auth" });
  user = account;
  push = false;
  await assert.rejects(remote.verify(token), { code: "auth" });
});

test("两个窗口同时改动时只接受当前版本，访客重开后读取最新排期与待办", async () => {
  let server = blob;
  const writes = [];
  const fake = async (location, options) => {
    if (options.method === "GET") return Response.json(server);
    const body = JSON.parse(options.body);
    writes.push({ location, options, body });
    if (server.sha !== body.sha) return http(409);
    server = { ...server, sha: next, content: body.content };
    return Response.json({ content: { sha: next } });
  };
  const editor = createRemote(fake), peer = createRemote(fake);
  const [a, b] = await Promise.all([editor.read(token), peer.read(token)]);
  a.calendar.weeklyEdit[1] = [{ t: "下周校对 🎉", d: true }];
  a.calendar.days[0].notes.push("审核链接");
  a.calendar.token = token;
  a.calendar.done = { "2027-01-04": true };
  a.calendar.finished = { 1: true };
  const [first, second] = await Promise.allSettled([
    editor.write(token, a.sha, a.calendar), peer.write(token, b.sha, b.calendar)
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(first.value.sha, next);
  assert.equal(second.reason.code, "conflict");
  assert.equal(writes.length, 2);
  const [{ location, options, body }] = writes;
  assert.equal(location, url);
  assert.equal(options.method, "PUT");
  assert.equal(options.headers.Authorization, "Bearer " + token);
  assert.equal(body.sha, sha);
  assert.equal(body.branch, "calendar-data");
  const raw = Buffer.from(body.content, "base64").toString("utf8");
  assert.ok(!raw.includes(token));
  assert.ok(!Object.hasOwn(JSON.parse(raw), "done"));
  assert.ok(!Object.hasOwn(JSON.parse(raw), "finished"));
  const opened = await createRemote(fake).read();
  assert.deepEqual(structuredClone(opened), structuredClone(first.value));
  assert.deepEqual(structuredClone(opened.calendar.weeklyEdit[1]), [{ t: "下周校对 🎉", d: true }]);
  assert.equal(opened.calendar.days[0].notes.at(-1), "审核链接");
});

test("访客限流或断网才尝试匿名镜像，镜像不可作为写入基准", async () => {
  for (const failure of [() => http(403, { "x-ratelimit-remaining": "0" }), () => http(429),
    () => http(502), () => { throw new TypeError("offline"); }]) {
    const requests = [];
    const remote = createRemote(async (location, options) => {
      requests.push([new URL(location), options]);
      return requests.length === 1 ? failure() : Response.json(defaults);
    });
    const snapshot = await remote.read();
    assert.deepEqual(structuredClone(snapshot), { calendar: defaults, mirror: true, sha: null });
    const [endpoint, options] = requests[1];
    assert.equal(endpoint.origin + endpoint.pathname,
      "https://raw.githubusercontent.com/lan9-conol/reddit-calendar/calendar-data/schedule.json");
    assert.ok(endpoint.searchParams.get("t"));
    assert.equal(options.method, "GET");
    assert.equal(options.headers?.Authorization, undefined);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    await assert.rejects(remote.write(token, snapshot.sha, snapshot.calendar), { code: "conflict" });
    assert.equal(requests.length, 2);
  }
});

test("授权请求和写入失败不访问镜像，错误提示不回显令牌或服务端正文", async () => {
  for (const [status, expected] of [[401,"auth"],[403,"auth"],[404,"auth"],[429,"rate"],
    [500,"network"],[409,"conflict"],[422,"conflict"],[400,"error"]]) {
    const requests = [];
    const remote = createRemote(async location => { requests.push(location); return http(status); });
    const check = error => error.code === expected && !error.message.includes(token);
    if (status !== 422) await assert.rejects(remote.read(token), check);
    await assert.rejects(remote.write(token, sha, defaults), check);
    assert.ok(requests.every(location => location.startsWith(url) && !location.includes(token)));
    assert.equal(requests.length, status === 422 ? 1 : 2);
  }
  const interrupted = createRemote(async () => { throw new Error(token); });
  await assert.rejects(interrupted.read(token), e => e.code === "network" && !e.message.includes(token));
});

test("拒绝无版本、无效编码、超大或损坏的云端文件，本地异常内容不会上传", async () => {
  for (const bad of [{ sha: "" }, { encoding: "none" }, { size: 1_000_001 }, { content: "!" },
    { content: "/w==" }, { content: encode("{}") }, { content: encode("{") }]) {
    let calls = 0;
    const remote = createRemote(async () => { calls++; return Response.json({ ...blob, ...bad }); });
    await assert.rejects(remote.read(), { code: "invalid" });
    assert.equal(calls, 1);
  }
  let writes = 0;
  const remote = createRemote(async () => { writes++; return Response.json({}); });
  for (const bad of [{}, { ...defaults, updatedBy: token }, { ...defaults, updatedBy: "稿".repeat(350000) }])
    await assert.rejects(remote.write(token, sha, bad), { code: "invalid" });
  assert.equal(writes, 0);
  await assert.rejects(remote.write(token, sha, defaults), { code: "error" });
});
