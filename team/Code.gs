// Google Apps Script V8. The only outbound request reads a public owner digest.
const OWNER_URL = 'https://raw.githubusercontent.com/lan9-conol/reddit-calendar/calendar-data/team-owner.json?t=';
const SECRET = /(?:github_pat_|gh[pousr]_|rc[am]\.[0-9a-f]{64})/i;
const CHUNK = 8000;

function output_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
function check_(ok, code) {
  if (!ok) throw { calendarError: code || 'invalid' };
}
function digest_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('');
}
function equal_(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function state_(store) {
  const saved = store.getProperty('state');
  return saved ? JSON.parse(saved) : {members:[], file:null};
}
function doGet() {
  try {
    const state = state_(PropertiesService.getScriptProperties());
    return output_({ok:true, service:'reddit-calendar-team-v1', active:!!state.file});
  } catch (_) { return output_({ok:false, code:'network'}); }
}
function doPost(e) {
  try {
    const body = e && e.postData && e.postData.contents;
    check_(typeof body === 'string' && body.length <= 1050000);
    let q;
    try { q = JSON.parse(body); } catch (_) { check_(false); }
    check_(record_(q) && ['read','write','list','add','remove'].includes(q.action));
    const store = PropertiesService.getScriptProperties();
    let role = null, memberId = null;
    if (q.action !== 'read' || q.token !== undefined) {
      check_(typeof q.token === 'string' && /^rc[am]\.[a-f0-9]{64}$/.test(q.token), 'auth');
      const digest = digest_(q.token);
      if (q.token.startsWith('rca.')) {
        verifyOwner_(store, digest);
        role = 'owner';
      } else {
        role = 'editor';
        memberId = digest.slice(0,32);
      }
    }
    // Authorization and revision checks use the same snapshot as the update.
    const lock = LockService.getScriptLock();
    check_(lock.tryLock(10000), 'network');
    try {
      const state = state_(store);
      if (memberId) check_(state.members.some(m => equal_(m.id, memberId)), 'auth');
      const result = dispatch_(store, state, q, role);
      return output_({ok:true, ...result});
    } finally { lock.releaseLock(); }
  } catch (error) {
    return output_({ok:false, code:error && error.calendarError || 'network'});
  }
}
function verifyOwner_(store, digest) {
  const now = Date.now();
  const cached = JSON.parse(store.getProperty('owner') || 'null');
  if (cached && now - cached.ts < 300000 && equal_(cached.digest, digest)) return;
  const response = UrlFetchApp.fetch(OWNER_URL + now, {muteHttpExceptions:true, followRedirects:false});
  const status = response.getResponseCode();
  check_(status !== 404, 'owner');
  check_(status === 200, 'network');
  const owner = JSON.parse(response.getContentText());
  check_(owner && typeof owner.digest === 'string' && /^[a-f0-9]{64}$/.test(owner.digest), 'owner');
  check_(equal_(digest, owner.digest), 'owner');
  store.setProperty('owner', JSON.stringify({digest, ts:now}));
}
function dispatch_(store, state, q, role) {
  if (q.action === 'read') {
    const result = {active:!!state.file};
    if (role) result.role = role;
    if (state.file) {
      result.sha = state.file.sha;
      result.calendar = load_(store, state.file);
    }
    return result;
  }
  if (q.action === 'write') {
    check_(state.file, 'missing');
    check_(q.sha === state.file.sha, 'conflict');
    check_(record_(q.calendar));
    q.calendar.updatedBy = role === 'owner' ? '日历管理员' : '协作成员';
    const sha = digest_(state.file.sha + ':' + Utilities.getUuid()).slice(0,40);
    save_(store, state, sha, q.calendar);
    return {active:true, sha, calendar:q.calendar};
  }
  check_(role === 'owner', 'owner');
  if (q.action !== 'list') {
    check_(typeof q.id === 'string' && /^[0-9a-f]{32}$/.test(q.id));
    const i = state.members.findIndex(m => m.id === q.id);
    if (q.action === 'remove') {
      check_(i !== -1, 'missing');
      state.members.splice(i,1);
    } else {
      check_(i === -1, 'duplicate');
      check_(typeof q.name === 'string' && q.name.trim() && q.name.length <= 60 && !SECRET.test(q.name));
      state.members.push({id:q.id, name:q.name.trim(), addedAt:new Date().toISOString()});
    }
    if (!state.file && q.action === 'add') save_(store, state, q.sha, q.calendar);
    else commit_(store, state);
  }
  return {members:state.members, active:!!state.file};
}
// A single property publishes the new file pointer and grants together.
function commit_(store, state) {
  const json = JSON.stringify(state);
  check_(Utilities.newBlob(json).getBytes().length <= 8500);
  store.setProperty('state',json);
}
function save_(store, state, sha, calendar) {
  check_(typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha));
  validate_(calendar);
  const text = JSON.stringify(calendar);
  const blob = Utilities.newBlob(text, 'application/json', 'schedule.json');
  check_(!SECRET.test(text) && blob.getBytes().length <= 1000000);
  const packed = Utilities.base64Encode(Utilities.gzip(blob).getBytes());
  check_(packed.length <= 26 * CHUNK);
  const slot = state.file && state.file.slot === 'a' ? 'b' : 'a';
  const chunks = {};
  let n = 0;
  for (let i = 0; i < packed.length; i += CHUNK) chunks[slot + n++] = packed.slice(i,i+CHUNK);
  store.setProperties(chunks);
  const file = {slot, n, sha, digest:digest_(packed)};
  check_(packed_(store,file) === packed, 'network');
  state.file = file;
  commit_(store,state);
}
function packed_(store, file) {
  const props = store.getProperties();
  let packed = '';
  for (let i = 0; i < file.n; i++) packed += props[file.slot+i] || '';
  check_(digest_(packed) === file.digest, 'network');
  return packed;
}
function load_(store, file) {
  const blob = Utilities.newBlob(Utilities.base64Decode(packed_(store,file)), 'application/x-gzip', 'schedule.gz');
  return JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'));
}
function record_(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function fields_(row, keys) {
  check_(record_(row) && Object.keys(row).every(k => keys.split(' ').includes(k)));
}
function strings_(list) {
  check_(Array.isArray(list) && list.every(s => typeof s === 'string'));
}
function text_(row, keys) {
  for (const k of keys.split(' ')) check_(row[k] === undefined || typeof row[k] === 'string');
  if (row.url) check_(/^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:[/?#][^\s]*)?$/i.test(row.url));
}
// Keep the public schedule schema separate from the private membership record.
function validate_(c) {
  fields_(c,'version days weeks weeklyEdit rules parked namechecks insurance updatedBy updatedAt');
  check_(c.version === 5 && Array.isArray(c.days) && c.days.length && Array.isArray(c.weeks));
  text_(c,'updatedAt updatedBy');
  check_(!c.updatedAt || Number.isFinite(Date.parse(c.updatedAt)));
  const weeks = new Map(), dates = new Map();
  for (const w of c.weeks) {
    fields_(w,'n range summary anchor');
    text_(w,'range summary anchor');
    check_(Number.isSafeInteger(w.n) && w.n > 0 && !weeks.has(w.n));
    weeks.set(w.n, null);
  }
  for (const d of c.days) {
    fields_(d,'date md dow week sub product status showcase notes title short url flair labels');
    text_(d,'date md dow sub product status title short url flair');
    check_(['定稿','补图','审查','复核','门槛','待补','新稿','无标记','留白'].includes(d.status));
    check_(!d.product || ['KBD','OWT','CoHDL','Conol'].includes(d.product));
    check_(d.showcase === undefined || typeof d.showcase === 'boolean');
    strings_(d.notes);
    if (d.labels !== undefined) {
      strings_(d.labels);
      check_(d.labels.every(v => ['补图','补标题','补正文','补链接','待验证','问版主','复核'].includes(v)));
    }
    const day = new Date(d.date + 'T00:00:00Z');
    check_(/^\d{4}-\d{2}-\d{2}$/.test(d.date) && Number.isFinite(+day) && day.toISOString().slice(0,10) === d.date);
    check_(!dates.has(d.date) && weeks.has(d.week));
    dates.set(d.date,d.week);
    const monday = +day - (day.getUTCDay()+6)%7 * 86400000;
    check_(weeks.get(d.week) === null || weeks.get(d.week) === monday);
    weeks.set(d.week,monday);
  }
  let previous = -Infinity;
  for (const w of c.weeks.slice().sort((a,b) => a.n-b.n)) {
    check_(w.anchor === undefined || dates.get(w.anchor) === w.n);
    const monday = weeks.get(w.n);
    if (monday !== null) { check_(monday > previous); previous = monday; }
  }
  check_(record_(c.weeklyEdit));
  for (const key of Object.keys(c.weeklyEdit)) {
    const list = c.weeklyEdit[key];
    check_(String(+key) === key && weeks.has(+key) && Array.isArray(list));
    for (const item of list) {
      fields_(item,'t d');
      check_(typeof item.t === 'string' && item.t.trim() && typeof item.d === 'boolean');
    }
  }
  strings_(c.namechecks);
  strings_(c.insurance);
  check_(Array.isArray(c.parked) && Array.isArray(c.rules));
  for (const p of c.parked) { fields_(p,'name why'); text_(p,'name why'); }
  for (const r of c.rules) {
    fields_(r,'sub product promote links flair hard url flairMode');
    text_(r,'sub product promote links flair hard url flairMode');
    check_(r.flairMode === undefined || ['required','optional','none'].includes(r.flairMode));
  }
}
