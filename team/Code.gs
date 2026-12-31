// Google Apps Script V8. UrlFetchApp reads the public owner digest. MailApp sends requested sign-in codes.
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
    check_(record_(q) && ['read','write','list','add','remove','requestCode','verifyCode','logout'].includes(q.action));
    const store = PropertiesService.getScriptProperties();
    let role = null, session = null;
    if (q.action === 'requestCode') {
      check_(q.token === undefined);
    } else if (q.action === 'verifyCode') {
      check_(typeof q.token === 'string' && /^rcm\.[a-f0-9]{64}$/.test(q.token), 'auth');
      session = digest_(q.token);
    } else if (q.action !== 'read' || q.token !== undefined) {
      check_(typeof q.token === 'string' && /^rc[am]\.[a-f0-9]{64}$/.test(q.token), 'auth');
      if (q.token.startsWith('rca.')) {
        verifyOwner_(store, digest_(q.token));
        role = 'owner';
      } else {
        role = 'editor';
        session = digest_(q.token);
      }
    }
    // Authorization, code consumption and revision checks share one snapshot.
    const lock = LockService.getScriptLock();
    check_(lock.tryLock(10000), 'network');
    try {
      const state = state_(store);
      const result = dispatch_(store, state, q, role, session);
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
function email_(input) {
  check_(typeof input === 'string' && input.length <= 254 && !/[\r\n]/.test(input));
  const email = input.trim().toLowerCase();
  check_(/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(email));
  check_(email.indexOf('@') <= 64 && !SECRET.test(email));
  return email;
}
function auth_(store, id) {
  return JSON.parse(store.getProperty('auth:' + id) || '{"sessions":[]}');
}
function saveAuth_(store, id, auth) {
  store.setProperty('auth:' + id, JSON.stringify(auth));
}
// Only current email grants count. A legacy device ID never proves a session.
function findSession_(store, state, session) {
  const props = store.getProperties();
  for (const m of state.members) {
    const saved = props['auth:' + m.id];
    if (!m.email || !saved) continue;
    const auth = JSON.parse(saved);
    if (auth.sessions.some(s => equal_(s, session))) return {id:m.id, auth};
  }
  return null;
}
function requestCode_(store, state, q) {
  const email = email_(q.email);
  const now = Date.now(), result = {active:!!state.file};
  // Keep the rolling limits across removal and re-addition. Unknown recipients
  // and throttled requests get exactly the same response as a successful send.
  const sends = JSON.parse(store.getProperty('sends') || '[]').filter(row => now - row[1] < 86400000);
  check_(sends.length < 80, 'rate');
  const key = digest_(email).slice(0,16);
  const recent = sends.filter(row => row[0] === key);
  const member = state.members.find(m => m.email === email);
  if (!member || !state.file || recent.length >= 10 || recent.some(row => now - row[1] < 60000)) return result;
  const auth = auth_(store, member.id);
  const code = String(parseInt(digest_(Utilities.getUuid()).slice(0,12),16) % 100000000).padStart(8,'0');
  const salt = Utilities.getUuid();
  auth.otp = {salt, hash:digest_(salt + code), expires:now + 600000, attempts:5};
  sends.push([key,now]);
  store.setProperty('sends',JSON.stringify(sends));
  saveAuth_(store,member.id,auth);
  try {
    MailApp.sendEmail({
      to:member.email, subject:'Reddit 发帖日历登录验证码',
      body:'Reddit 发帖日历专用验证码为 ' + code + '，10 分钟内有效，仅可使用一次。请勿转发或告诉他人。'
    });
  } catch (_) {
    delete auth.otp;
    saveAuth_(store,member.id,auth);
    check_(false,'network');
  }
  return result;
}
function verifyCode_(store, state, q, session) {
  const email = email_(q.email);
  const member = state.members.find(m => m.email === email);
  check_(state.file && member && typeof q.code === 'string' && /^\d{8}$/.test(q.code),'expired');
  const auth = auth_(store, member.id), otp = auth.otp;
  check_(otp && otp.expires > Date.now() && otp.attempts > 0,'expired');
  if (!equal_(otp.hash,digest_(otp.salt + q.code))) {
    if (--otp.attempts === 0) delete auth.otp;
    saveAuth_(store,member.id,auth);
    check_(false,'expired');
  }
  check_(!findSession_(store,state,session),'auth');
  const result = read_(store,state,'editor');
  // Consume the challenge and grant a browser session with a single write.
  auth.sessions = auth.sessions.slice(-7).concat(session);
  delete auth.otp;
  saveAuth_(store,member.id,auth);
  return result;
}
function read_(store, state, role) {
  const result = {active:!!state.file};
  if (role) result.role = role;
  if (state.file) {
    result.sha = state.file.sha;
    result.calendar = load_(store, state.file);
  }
  return result;
}
function dispatch_(store, state, q, role, session) {
  if (q.action === 'requestCode') return requestCode_(store,state,q);
  if (q.action === 'verifyCode') return verifyCode_(store,state,q,session);
  const login = session && findSession_(store,state,session);
  if (session) check_(login,'auth');
  if (q.action === 'logout') {
    check_(login,'auth');
    login.auth.sessions = login.auth.sessions.filter(s => !equal_(s,session));
    saveAuth_(store,login.id,login.auth);
    return {active:!!state.file};
  }
  if (q.action === 'read') return read_(store,state,role);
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
  if (q.action === 'remove') {
    check_(typeof q.id === 'string' && /^[0-9a-f]{32}$/.test(q.id));
    const i = state.members.findIndex(m => m.id === q.id);
    check_(i !== -1, 'missing');
    state.members.splice(i,1);
    commit_(store, state);
    store.deleteProperty('auth:' + q.id);
  } else if (q.action === 'add') {
    fields_(q,'action token email sha calendar');
    const email = email_(q.email);
    check_(!state.members.some(m => m.email === email),'duplicate');
    const id = Utilities.getUuid().replace(/-/g,'').toLowerCase();
    check_(!state.members.some(m => m.id === id) && !store.getProperty('auth:' + id),'network');
    state.members.push({id,email,addedAt:new Date().toISOString()});
    if (!state.file) save_(store,state,q.sha,q.calendar);
    else commit_(store,state);
  }
  const members = state.members.map(m => ({id:m.id,email:m.email || '',addedAt:m.addedAt}));
  return {members,active:!!state.file};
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
