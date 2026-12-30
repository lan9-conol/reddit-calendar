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
const { normalizeCalendar, safeUrl, scheduleConflict, reschedule, shiftCalendar, postLabels, needsWork, flairFor, markAnchors, restoreAnchors } = runInNewContext(
  script("calendar-core") + "\n;({ normalizeCalendar, safeUrl, scheduleConflict, reschedule, shiftCalendar, postLabels, needsWork, flairFor, markAnchors, restoreAnchors })",
  { document, URL, structuredClone }
);
const normalize = value => structuredClone(normalizeCalendar(value));

test("云端顺延后，访客的本机已发标记跟着原稿移动，旧日期上的新稿不继承", () => {
  const sent = markAnchors(defaults,{"2027-01-04":1},false);
  const {calendar} = shiftCalendar(defaults,"2027-01-04","2027-02-28");
  const next = structuredClone(restoreAnchors(calendar,sent,false));
  assert.deepEqual(next,{"2027-01-11":1});
  assert.deepEqual(structuredClone(restoreAnchors(defaults,sent,false)),{"2027-01-04":1});
  const moved = calendar.days.find(d => d.date === "2027-01-11");
  moved.title = "新标题";
  assert.equal(restoreAnchors(calendar,sent,false)["2027-01-11"],1);
  moved.url = "https://example.com/another";
  assert.deepEqual(structuredClone(restoreAnchors(calendar,sent,false)),{});
});

test("云端变更没有链接的稿件时，通过项目、板块和标题识别本机已发标记", () => {
  const sample = normalize(defaults);
  const d = sample.days.find(d => d.status !== "留白");
  d.url = "";
  const marks = markAnchors(sample,{[d.date]:1},false);
  assert.equal(restoreAnchors(sample,marks,false)[d.date],1);
  d.title += "（其他主题）";
  assert.equal(restoreAnchors(sample,marks,false)[d.date],undefined);
});

test("本机整周完成标记按周的基准日移动，不写入云端排期", () => {
  const week = markAnchors(defaults,{2:1},true);
  const result = shiftCalendar(defaults,"2027-01-03","2027-02-27");
  const found = restoreAnchors(result.calendar,week,true);
  assert.equal(found[result.weekMap.get(2)],1);
  assert.equal(Object.hasOwn(result.calendar,"finished"),false);
  assert.deepEqual(structuredClone(restoreAnchors(defaults,week,true)),{2:1});
});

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

// Copy results across the VM boundary before comparing objects with strict equality.
const shift = (...args) => structuredClone(shiftCalendar(...args));

test("顺延一周保留 56 天的原始间隔、留白、稿件、标签和笔记链接，预览不修改原排期", () => {
  const source = structuredClone(defaults);
  source.days[0].title = "编辑后的标题";
  source.days[0].labels = ["复核", "补标题"];
  source.days[2].notes = ["留白日也有工作安排"];
  const before = structuredClone(source);
  const { calendar, offset, issues } = shift(source, "2027-01-04", "2027-02-28");
  assert.deepEqual(source, before);
  assert.equal(offset, 7);
  assert.deepEqual(issues, []);
  assert.equal(calendar.days.length, 56);
  assert.equal(calendar.weeks.length, 8);
  assert.equal(calendar.weeks[0].range, "01-04 – 01-10");
  for (const [i, day] of calendar.days.entries()) {
    const old = source.days[i];
    const date = new Date(Date.parse(old.date) + 7 * 86400000).toISOString().slice(0, 10);
    assert.deepEqual(day, { ...old, date, md: date.slice(5) });
  }
  assert.deepEqual(normalize(calendar), calendar);
});

test("跨年提前一周能再移回原日期，周次与编辑待办可还原", () => {
  const earlier = shift(defaults, "2026-12-21", "2027-02-14");
  assert.equal(earlier.offset, -7);
  assert.equal(earlier.calendar.days[7].date, "2026-12-28");
  assert.match(earlier.calendar.weeklyEdit[1][0].t, /12-28/);
  const { calendar } = shift(normalize(earlier.calendar), "2026-12-28", "2027-02-21");
  assert.deepEqual(calendar.days, defaults.days);
  assert.deepEqual(calendar.weeklyEdit, defaults.weeklyEdit);
});

test("从周二开始按自然周重排，周日限制和同周同项目冲突只提示，不擅自移动帖子", () => {
  const { calendar, offset, issues } = shift(defaults, "2026-12-29", "2027-02-22");
  assert.equal(offset, 1);
  assert.equal(calendar.weeks.length, 9);
  assert.equal(calendar.weeks[0].range, "12-29 – 01-03");
  assert.deepEqual(calendar.days.filter(d => d.week === 1).map(d => d.dow),
    ["周二", "周三", "周四", "周五", "周六", "周日"]);
  assert.equal(calendar.days.at(-1).week, 9);
  assert.equal(calendar.days.at(-1).dow, "周一");
  assert.deepEqual(calendar.days.filter(d => d.showcase).map(d => d.date), ["2027-01-11", "2027-01-18"]);
  for (const date of ["2027-01-11", "2027-01-18"]) {
    assert.ok(issues.some(i => i.date === date && /周日|Showcase Sunday/.test(i.message)));
  }
  assert.ok(issues.some(i => i.date === "2027-01-13" && i.message.includes("OWT")));
  assert.deepEqual(normalize(calendar), calendar);
});

test("平移经过闰日和月末时连续计日，不丢失一天", () => {
  const { calendar, offset } = shift(defaults, "2028-02-28", "2028-04-23");
  assert.equal(offset, 427);
  assert.equal(calendar.days.length, 56);
  assert.deepEqual(calendar.days.slice(0, 3).map(d => [d.date, d.md, d.dow]), [
    ["2028-02-28", "02-28", "周一"], ["2028-02-29", "02-29", "周二"], ["2028-03-01", "03-01", "周三"]
  ]);
  assert.deepEqual(normalize(calendar), calendar);
});

test("清单中关联帖子的日期随稿件移动，勾选与手写说明保留", () => {
  const source = structuredClone(defaults);
  const custom = { t: "01-04 版本演示，保留 01.04 的会议记录", d: false };
  source.weeklyEdit[1][0].d = true;
  source.weeklyEdit[1].push({ t: "r/opensource（01.04 发）审核 · 新标题", d: true }, custom);
  const { calendar } = shift(source, "2027-01-04", "2027-02-28");
  const tasks = calendar.weeklyEdit[1];
  assert.deepEqual(tasks[0], { t: defaults.weeklyEdit[1][0].t.replace("01-04", "01-11"), d: true });
  assert.deepEqual(tasks[1], { t: defaults.weeklyEdit[1][1].t.replace("01-10", "01-17"), d: false });
  assert.deepEqual(tasks[2], defaults.weeklyEdit[1][2]);
  assert.deepEqual(tasks[3], { t: "r/opensource（01.11 发）审核 · 新标题", d: true });
  assert.deepEqual(tasks[4], custom);
});

test("新旧范围重叠时，已发布标记跟随原稿，不串到新占用该日期的帖子", () => {
  const done = { "2026-12-28": 1, "2027-01-04": 1 };
  const finished = { 2: 1 };
  const next = shift(defaults, "2027-01-04", "2027-02-28", done, finished);
  assert.deepEqual(done, { "2026-12-28": 1, "2027-01-04": 1 });
  assert.deepEqual(next.done, { "2027-01-04": 1, "2027-01-11": 1 });
  assert.deepEqual(next.finished, finished);
  const reversed = shift(next.calendar, "2026-12-28", "2027-02-21", next.done, next.finished);
  assert.deepEqual(reversed.done, done);
});

test("跨两次平移后首尾周重新分组，同周待办合并，整周勾选跟随旧周首日", () => {
  const source = shift(defaults, "2026-12-29", "2027-02-22").calendar;
  source.weeklyEdit[2] = [{ t: "跟进原稿", d: true }];
  source.weeklyEdit[9] = [{ t: "选下月的稿", d: false }];
  const { calendar, finished, issues } = shift(source, "2027-01-04", "2027-02-28", {}, { 9: 1 });
  assert.equal(calendar.weeks.length, 8);
  assert.equal(calendar.weeklyEdit[1].length, 4);
  assert.deepEqual(calendar.weeklyEdit[1].at(-1), source.weeklyEdit[2][0]);
  assert.deepEqual(calendar.weeklyEdit[8], source.weeklyEdit[9]);
  assert.deepEqual(finished, { 8: 1 });
  assert.deepEqual(issues, []);
});

test("导入排期缺少某些日期时，按实际日期间隔补齐，不把后续稿件挤到前面", () => {
  const source = structuredClone(defaults);
  source.days.splice(2, 1);
  const { calendar } = shift(normalize(source), "2027-01-04", "2027-02-28");
  assert.equal(calendar.days[2].date, "2027-01-06");
  assert.equal(calendar.days[2].status, "留白");
  assert.equal(calendar.days[3].date, "2027-01-07");
  assert.equal(calendar.days[3].url, defaults.days[3].url);
});

test("延长结束日期补出空白周，缩短只裁掉末尾留白", () => {
  const { calendar, offset } = shift(defaults, "2026-12-28", "2027-03-01");
  assert.equal(offset, 0);
  assert.equal(calendar.days.length, 64);
  assert.equal(calendar.weeks.length, 10);
  assert.equal(calendar.days.at(-1).date, "2027-03-01");
  assert.ok(calendar.days.slice(56).every(d => d.status === "留白" && !d.url && !d.notes.length));
  assert.deepEqual(normalize(calendar), calendar);
  const trimmed = shift(calendar, "2026-12-28", "2027-02-16").calendar;
  assert.deepEqual(trimmed.days, defaults.days.slice(0, 51));
  assert.deepEqual(normalize(trimmed), trimmed);
});

test("结束日早于平移后的最后一个帖子或留白日备注时拒绝裁剪", () => {
  assert.throws(() => shift(defaults, "2027-01-04", "2027-02-22"));
  const source = structuredClone(defaults);
  source.days.at(-1).notes.push("留档备用");
  assert.throws(() => shift(source, "2026-12-28", "2027-02-20"));
  assert.deepEqual(source.days.at(-1).notes, ["留档备用"]);
});

test("最后一周即使没有发帖，也不能裁掉待办和整周完成标记", () => {
  const source = shift(defaults, "2026-12-28", "2027-02-28").calendar;
  assert.throws(() => shift(source, "2026-12-28", "2027-02-21", {}, { 9: 1 }));
  source.weeklyEdit[9] = [{ t: "下一轮选题", d: true }];
  assert.throws(() => shift(source, "2026-12-28", "2027-02-21"));
});

test("无效日期、非闰年的二月二十九日和倒置区间不能应用", () => {
  for (const [start, end] of [
    ["", "2027-03-01"], ["2026-12-28", ""], ["2027-02-29", "2027-05-15"],
    ["2026-12-28", "2027-02-29"], ["2027-02-28", "2027-01-04"]
  ]) assert.throws(() => shift(defaults, start, end));
});

test("跨周平移后重载并调回原日期，第二周待办和整周标记仍在第二周", () => {
  const source = structuredClone(defaults);
  source.weeklyEdit[2] = [{t:"跟进审核", d:true}];
  for (let shiftDays = 1; shiftDays <= 6; shiftDays++) {
    const start = "2026-12-" + (28 + shiftDays);
    const newStart = shiftDays <= 3 ? start : "2027-01-0" + (shiftDays - 3);
    const next = shift(source, newStart, "2027-02-" + (21 + shiftDays), {}, {2:1});
    const back = shift(normalize(next.calendar), "2026-12-28", "2027-02-21", {}, next.finished);
    assert.deepEqual(back.calendar.weeklyEdit, source.weeklyEdit);
    assert.deepEqual(back.finished, {2:1});
  }
});

test("调整一份日历时不清除范围外已有的本机标记", () => {
  const done = { "2026-10-05":1, "2026-12-28":1 };
  const finished = { 2:1, 10:1 };
  const next = shift(defaults, "2027-01-04", "2027-02-28", done, finished);
  assert.deepEqual(next.done, { "2026-10-05":1, "2027-01-04":1 });
  assert.deepEqual(next.finished, finished);
});

test("拒绝导入落到其他周的待办基准日期", () => {
  const input = structuredClone(defaults);
  input.weeks[0].anchor = input.days[7].date;
  assert.throws(() => normalize(input), /基准日期/);
});
