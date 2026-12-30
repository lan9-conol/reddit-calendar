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
const { normalizeCalendar, safeUrl, scheduleConflict, reschedule, postLabels, needsWork, flairFor } = runInNewContext(
  script("calendar-core") + "\n;({ normalizeCalendar, safeUrl, scheduleConflict, reschedule, postLabels, needsWork, flairFor })",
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
  assert.throws(() => reschedule(days, post.date, target.date, { ...post, flair: "Showcase Sunday" }), /周日/);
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

test("导入保留合法的附加标签，拒绝格式错误或未知的标签", () => {
  const [post] = fixture();
  const read = labels => normalize({ days: [{ ...post, labels }] }).days[0];
  const labels = ["补图", "补标题", "补正文", "补链接", "待验证", "问版主"];
  assert.deepEqual(read(labels).labels, labels);
  for (const invalid of ["补图", ["补图", 1], ["未知标签"]]) assert.throws(() => read(invalid));
});

test("审核、复核可以分别记录，复核也可作为附加任务", () => {
  const [post] = fixture();
  for (const status of ["审查", "复核"]) {
    const d = normalize({ days:[{ ...post, status, labels:["复核", "补图"] }] }).days[0];
    assert.deepEqual([...postLabels(d)], status === "审查" ? ["审查", "复核", "补图"] : ["复核", "补图"]);
  }
});

test("主状态排在最前，重复标签仅显示一次，留白不显示标签", () => {
  const labels = ["补标题", "补图", "补标题"];
  assert.deepEqual([...postLabels({ status: "补图", labels })], ["补图", "补标题"]);
  assert.deepEqual([...postLabels({ status: "新稿" })], ["新稿"]);
  assert.deepEqual([...postLabels({ status: "留白", labels })], []);
});

test("待处理范围包含有附加任务的定稿和未定稿，排除已发布及留白", () => {
  const draft = { status: "补图" }, final = { status: "定稿" }, labels = ["待验证"];
  assert.equal(needsWork(draft, false), true);
  assert.equal(needsWork(final, false), false);
  assert.equal(needsWork({ ...final, labels }, false), true);
  assert.equal(needsWork({ ...draft, labels }, true), false);
  assert.equal(needsWork({ status: "留白", labels }, false), false);
});

test("改期时附加标签跟随帖子，原日期不残留标签", () => {
  const [post, target] = fixture();
  post.labels = ["问版主", "补链接"];
  const [source, moved] = reschedule([post, target], post.date, target.date, post);
  assert.deepEqual(structuredClone(moved.labels), ["问版主", "补链接"]);
  assert.deepEqual(structuredClone(source.labels ?? []), []);
});

test("20 篇排期逐篇核对 Flair，同一板块可以使用不同标签", () => {
  const expected = {
    "2026-12-28": "Project", "2026-12-29": "Dev showcase", "2026-12-31": "I Made This 🤖",
    "2027-01-04": "Promotional", "2027-01-10": "Showcase Sunday", "2027-01-12": "无可选项",
    "2027-01-16": "无可选项", "2027-01-17": "Showcase Sunday", "2027-01-18": "My Build",
    "2027-01-19": "无可选项", "2027-01-26": "I Made This 🤖", "2027-01-28": "Show and Tell",
    "2027-01-30": "无可选项", "2027-02-01": "Promotion", "2027-02-02": "无可选项",
    "2027-02-09": "无可选项", "2027-02-11": "Workflow/Prompt", "2027-02-13": "Majority AI Coded",
    "2027-02-15": "SHOW IH", "2027-02-16": "Showcase/Project"
  };
  const posts = defaults.days.filter(d => d.status !== "留白");
  assert.deepEqual(Object.fromEntries(posts.map(d => [d.date,flairFor(d,defaults.rules)])),expected);
});

test("旧版存档按原稿匹配 Flair，保留日期、手填值和自定义版规", () => {
  const old = structuredClone(defaults);
  for (const r of old.rules) {
    if (!r.flairMode) continue;
    delete r.flairMode;
    r.flair = r.sub === "r/macro_pads" ? "必须选对" : "笔记没写";
  }
  for (const d of old.days) delete d.flair;
  const byDate = (rows,date) => rows.find(d => d.date === date);
  const post = byDate(old.days,"2027-02-13");
  post.flair = "";
  old.days = structuredClone(reschedule(old.days,post.date,"2027-02-14",post));
  byDate(old.days,"2026-12-28").flair = "Custom";
  byDate(old.days,"2027-02-16").url = "https://example.org/different-draft";
  old.rules.find(r => r.sub === "r/cyberDeck").flair = "自定义规则";
  const data = normalize(old);
  const read = date => flairFor(byDate(data.days,date),data.rules);
  assert.equal(read("2027-02-14"), "Majority AI Coded");
  assert.equal(read("2027-02-16"), "必选，待核对");
  assert.equal(read("2027-02-11"), "Workflow/Prompt");
  assert.equal(read("2027-01-12"), "无可选项");
  assert.equal(read("2027-02-01"), "Promotion");
  assert.equal(read("2026-12-28"), "Custom");
  assert.equal(data.rules.find(r => r.sub === "r/cyberDeck").flair,"自定义规则");
  assert.deepEqual(normalize(data),data);
});

test("新稿不沿用旧稿的 AI 声明，手动清空后保持待核对", () => {
  const data = structuredClone(defaults);
  const post = data.days.find(d => d.sub === "r/madeinrust");
  post.flair = "";
  const read = normalize(data);
  assert.equal(flairFor(read.days.find(d => d.date === post.date),read.rules),"必选，待核对");
  assert.equal(flairFor({sub:"r/MADEINRUST"},read.rules),"必选，待核对");
  assert.equal(flairFor({sub:"r/foss"},read.rules),"无可选项");
  data.rules[0].flairMode = "unknown";
  assert.throws(() => normalize(data),/Flair/);
});

test("板块名忽略大小写，手填 Flair 优先于版规", () => {
  const rules = [{ sub: "r/Example", flair: "Promotional" }];
  const post = { ...fixture()[0], sub: "r/EXAMPLE" };
  assert.equal(flairFor(post, rules), "Promotional");
  assert.equal(flairFor({ ...post, flair: "Discussion" }, rules), "Discussion");
  assert.equal(flairFor(post, []), "待核对");
});

test("手填 Flair 可导入和改期，非字符串会被拒绝", () => {
  const [post, target] = fixture();
  const read = flair => normalize({ days: [{ ...post, flair }, target] }).days;
  for (const value of [null, 1, ["Discussion"]]) assert.throws(() => read(value));
  const days = read("Discussion");
  assert.equal(days[0].flair, "Discussion");
  const [source, moved] = reschedule(days, post.date, target.date, days[0]);
  assert.equal(moved.flair, "Discussion");
  assert.equal(source.flair ?? "", "");
});

test("旧数据只给未修改的原帖补齐待办标签，保留手动清空的结果", () => {
  const { labels, ...legacy } = defaults.days.find(d => d.labels?.length);
  const read = post => normalize({ days: [post] }).days[0].labels ?? [];
  assert.deepEqual(read(legacy), labels);
  assert.deepEqual(read({ ...legacy, labels: [] }), []);
  assert.deepEqual(read({ ...legacy, title: "重新拟定的标题" }), []);
});
