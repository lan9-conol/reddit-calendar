import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Exercise the scripts shipped in the standalone HTML, without a browser or build step.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
function script(id) {
  const match = html.match(new RegExp(`<script[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</script>`));
  assert.ok(match, `Missing script #${id}`);
  return match[1];
}
const textContent = script("app-data");
const defaults = JSON.parse(textContent);
const document = { getElementById: id => id === "app-data" ? { textContent } : null };
const { normalizeCalendar, safeUrl, scheduleConflict, reschedule } = runInNewContext(
  script("calendar-core") + "\n;({ normalizeCalendar, safeUrl, scheduleConflict, reschedule })",
  { document, URL, structuredClone }
);
const normalize = value => structuredClone(normalizeCalendar(value));

test("默认日历完整往返，每周的日期和项目不重复", () => {
  const data = normalize(defaults);
  assert.deepEqual(data, defaults);
  for (const week of data.weeks) {
    const days = data.days.filter(d => d.week === week.n);
    assert.deepEqual(days.map(d => d.dow), [..."一二三四五六日"].map(s => "周" + s));
    assert.equal(new Set(days.map(d => d.date)).size, days.length);
    for (const day of days) assert.equal(scheduleConflict(days, day), "");
  }
});

test("旧版分享数据补齐缺少的版规、周次和清单，保留编辑内容", () => {
  const days = structuredClone(defaults.days);
  const day = days.find(d => d.status !== "留白");
  day.title = "修订后的标题";
  const data = normalize({ days });
  assert.deepEqual(data, { ...defaults, days });
  data.weeklyEdit[day.week] = [{ t: "核对链接", d: true }];
  assert.deepEqual(normalize(data), data);
});

test("空排期、日期错误或损坏的清单会被拒绝，默认数据仍可读取", () => {
  const [first] = defaults.days;
  for (const days of [[], [first, first], [{ ...first, date: "2027-02-29" }], [{ ...first, notes: 1 }]]) {
    assert.throws(() => normalize({ days }));
  }
  assert.throws(() => normalize({ ...defaults, weeklyEdit: { [first.week]: [{ t: "" }] } }));
  assert.deepEqual(normalize({ days: defaults.days }), defaults);
});

test("只接受有效的 HTTP(S) 笔记链接", () => {
  assert.equal(safeUrl("https://example.org/note"), "https://example.org/note");
  for (const url of ["javascript:void(0)", "data:text/html,test", "//example.org", "https://user@example.org"]) {
    assert.equal(safeUrl(url), "");
    assert.throws(() => normalize({ days: [{ ...defaults.days[0], url }] }));
    assert.throws(() => normalize({ ...defaults, rules: [{ url }] }));
  }
});

test("同周同项目不能重复排期，允许原位编辑、留白和跨周安排", () => {
  const post = { date: "2027-01-04", week: 2, status: "新稿", product: "OWT" };
  const next = { ...post, date: "2027-01-05" };
  assert.ok(scheduleConflict([post], next));
  assert.equal(scheduleConflict([post], { ...post, status: "定稿" }), "");
  assert.equal(scheduleConflict([post], { ...next, status: "留白" }), "");
  assert.equal(scheduleConflict([{ ...post, status: "留白" }], next), "");
  assert.equal(scheduleConflict([post], { ...next, product: "Conol" }), "");
  assert.equal(scheduleConflict([post], { ...next, date: "2027-01-11", week: 3 }), "");
});

test("同一周不能混入另一个自然周的日期，避免网格漏掉同星期的帖子", () => {
  const [monday] = defaults.days;
  const next = defaults.days.find(d => d.dow === monday.dow && d.week !== monday.week);
  assert.throws(() => normalize({ days: [monday, { ...next, week: monday.week }] }));
  assert.throws(() => normalize({ days: [{ ...monday, week: next.week }, { ...next, week: monday.week }] }));
});

function fixture() {
  const post = { sub: "r/opensource", product: "OWT", status: "新稿", title: "原稿", short: "摘要",
    notes: ["核对链接"], url: "https://example.org/note", showcase: false };
  const empty = { sub: "", product: "", status: "留白", title: "留白", short: "", notes: [], url: "", showcase: false };
  return [
    { date: "2027-01-04", md: "01-04", dow: "周一", week: 2, ...post },
    { date: "2027-01-05", md: "01-05", dow: "周二", week: 2, ...empty },
    { date: "2027-01-13", md: "01-13", dow: "周三", week: 3, ...empty }
  ];
}

test("同周和跨周改期都采用目标日期，清空原位置并保留修改后的内容", () => {
  for (const targetIndex of [1, 2]) {
    const days = fixture(), [post] = days, target = days[targetIndex];
    const fields = { ...post, title: "修订稿" };
    const moved = structuredClone(reschedule(days, post.date, target.date, fields));
    assert.deepEqual(days, fixture());
    assert.deepEqual(fields, { ...fixture()[0], title: "修订稿" });
    const { date, md, dow, week } = target;
    assert.deepEqual(moved[targetIndex], { ...fields, date, md, dow, week });
    assert.equal(moved[0].status, "留白");
    assert.equal(moved[0].date, post.date);
    assert.deepEqual(moved[0].notes, []);
    assert.equal(moved[0].url, "");
  }
});

test("改期不能覆盖已有帖子、留白日备注或同周另一个同项目安排", () => {
  const [post, empty, later] = fixture();
  const occupied = { ...empty, product: "Conol", status: "定稿", sub: "r/SideProject", title: "另一篇" };
  const conflict = { ...post, date: "2027-01-11", md: "01-11", week: 3 };
  for (const target of [occupied, { ...empty, notes: ["保留备注"] }]) {
    assert.throws(() => reschedule([post, target], post.date, target.date, post));
  }
  assert.throws(() => reschedule([post, empty, conflict, later], post.date, later.date, post));
});

test("已发布帖子不能改期，Showcase 按目标日判断是否为周日", () => {
  const days = fixture(), [post, target] = days;
  assert.throws(() => reschedule(days, post.date, target.date, post, { [post.date]: true }));
  const sunday = { ...target, date: "2027-01-10", md: "01-10", dow: "周日" };
  const showcase = { ...post, sub: "r/VibeCodeDevs", showcase: true };
  const moved = reschedule([post, target, sunday], post.date, sunday.date, showcase);
  assert.equal(moved[2].showcase, true);
  assert.throws(() => reschedule(moved, sunday.date, target.date, moved[2]));
  assert.deepEqual(days, fixture());
});

test("允许原位编辑，也能在空白日新建帖子", () => {
  const days = fixture(), [post, empty] = days;
  const edited = reschedule(days, post.date, post.date, { ...post, title: "新标题" });
  assert.equal(edited[0].title, "新标题");
  const created = reschedule(days, empty.date, empty.date, { ...post, product: "Conol" });
  assert.equal(created[1].date, empty.date);
  assert.equal(created[1].product, "Conol");
  assert.deepEqual(days, fixture());
});
