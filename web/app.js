'use strict';
/* GCM UPMARK: marks entry, approvals and parents' weekly report. Single-page app (no build step; embedded in
   the Go binary). Teachers, administrators and parents share one shell styled as "Bold School". */
const $app = document.getElementById('app');
const S = { me: null, data: null, counts: null, q: '', banner: '', notes: { notifications: [], unread: 0 }, offline: !navigator.onLine };
let W = null; // active grading workspace

// ---------- theme ----------
const store = { get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (_) {} } };
function applyTheme(t) { if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; }
applyTheme(store.get('rea:theme'));
function cycleTheme() {
  const order = ['auto', 'light', 'dark'], cur = store.get('rea:theme') || 'auto', nx = order[(order.indexOf(cur) + 1) % 3];
  store.set('rea:theme', nx === 'auto' ? null : nx); applyTheme(nx);
  toast({ auto: 'Theme follows your phone', light: 'Light theme', dark: 'Dark theme' }[nx]);
}

// ---------- helpers ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const clean = (kids) => kids.flat(Infinity).filter((k) => k != null && k !== false);
const add = (el, ...kids) => el.append(...clean(kids));
const fill = (el, ...kids) => el.replaceChildren(...clean(kids));
function mount(...nodes) { document.body.classList.remove('ws'); $app.replaceChildren(...clean(nodes)); window.scrollTo(0, 0); }
let toastT;
function toast(msg, bad) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toastT); toastT = setTimeout(() => (t.className = ''), bad ? 4500 : 2400);
}
async function api(method, path, body) {
  const opt = { method, headers: { 'X-Requested-With': 'rea' }, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  let res;
  try { res = await fetch('/api' + path, opt); } catch (e) { const err = new Error('You are offline'); err.offline = true; throw err; }
  let data = {};
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) {
    if (res.status === 401 && S.me) { S.me = null; viewLogin(); }
    const err = new Error(data.error || 'Request failed'); err.status = res.status; err.data = data; throw err;
  }
  return data;
}
// cachedGet keeps the last good answer on this device so screens still open without a connection.
async function cachedGet(path) {
  try { const d = await api('GET', path); store.set('rea:get:' + path, JSON.stringify(d)); return d; }
  catch (e) { const c = e.offline && store.get('rea:get:' + path); if (c) { S.offline = true; return JSON.parse(c); } throw e; }
}
const todayStr = (off = 0) => { const d = new Date(); d.setDate(d.getDate() + off); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const fmtDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };
const fmtTs = (s) => (s ? new Date(s).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const ago = (s) => { const m = Math.round((Date.now() - new Date(s)) / 60000); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : m < 1440 ? Math.round(m / 60) + 'h ago' : Math.round(m / 1440) + 'd ago'; };
const num = (v) => (v == null ? '' : String(v));
const label = (c, s) => (s ? c + '-' + s : c);
const shortCls = (c, s) => label(String(c).replace(/^(grade|class)\s*/i, ''), s);
const isAdmin = () => S.me && S.me.role === 'admin';
// Colour means one thing everywhere: olive = done, butter = in progress, lavender = waiting on someone else,
// pink = needs attention, sky = information. Status words are the same on every screen.
const STATUS = { draft: ['Draft', 's-prog'], admin: ['With admin', 's-wait'], approved: ['Approved', 's-done'] };
const statusKey = (e) => (e.status === 'draft' ? 'draft' : e.approved_at ? 'approved' : 'admin');
const SYNC = { green: 'Synced to ERP', yellow: 'Not synced yet', red: 'Sync retrying' };
const syncDot = (s) => h('i', { class: 'sdot ' + s.state, title: SYNC[s.state] + (s.last_error ? ': ' + s.last_error : ''), 'aria-label': SYNC[s.state] });
const stBadge = (e, sync) => h('span', { class: 'badge ' + STATUS[statusKey(e)][1] }, sync && syncDot(sync), STATUS[statusKey(e)][0]);
// testName leads with the subject; class, test and date sit underneath in grey.
const testMeta = (e) => [label(e.class_name, e.section), e.sub_type, e.topic, e.date && fmtDate(e.date)].filter(Boolean).join(' · ');
const testName = (e, extra) => (e.subjects ? h('div', { class: 'tn' }, h('b', {}, subjOf(e)), h('div', { class: 'small mute' }, testMeta(e) + (extra ? ' · ' + extra : ''))) : h('b', {}, e.label));
// emptyState: an icon that says what is missing, one line, and the next step when there is one.
const emptyState = (ic, text, action) => h('div', { class: 'empty' }, h('span', { class: 'ei' }, icon(ic)), h('div', {}, text), action && h('div', { style: 'margin-top:12px' }, action));

// ---------- icons & shapes ----------
const ICONS = {
  home: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  plus: 'M12 5v14M5 12h14',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  users: 'M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM21 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  school: 'M3 21h18M5 21V10l7-5 7 5v11M9 21v-6h6v6',
  refresh: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  check: 'M5 12l5 5L20 7',
  alert: 'M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.5 5h13l3.5 7v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  menu: 'M3 6h18M3 12h18M3 18h18',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  split: 'M4 6h16M4 12h16M4 18h16M9 4v4M15 10v4M7 16v4',
  card: 'M4 5h16v14H4zM8 10h8M8 14h5',
  table: 'M3 4h18v16H3zM3 10h18M3 15h18M9 4v16',
  printer: 'M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6z',
  layers: 'M12 2l10 5-10 5L2 7zM2 17l10 5 10-5M2 12l10 5 10-5',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0',
  pulse: 'M3 12h4l3-8 4 16 3-8h4',
  back: 'M15 6l-6 6 6 6',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  undo: 'M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-1',
  msg: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  bulb: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z',
  report: 'M6 2h9l5 5v15H6zM14 2v5h5M9 12h8M9 16h8M9 8h3',
  student: 'M2 9l10-5 10 5-10 5zM6 11v5c3 2.5 9 2.5 12 0v-5M22 9v6',
  teacher: 'M10 4h11v11h-7M7 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 21v-1a5 5 0 0 1 10 0v1M14 10l3-3',
  cal: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 9h16M9 2v4M15 2v4',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.8l6.1-.9z',
};
const NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v); return e; }
function icon(name) { const s = svgEl('svg', { viewBox: '0 0 24 24', class: 'ic', 'aria-hidden': 'true' }); s.append(svgEl('path', { d: ICONS[name] || ICONS.grid })); return s; }
const FLOWER = [[78, 50], [64, 74.2], [36, 74.2], [22, 50], [36, 25.8], [64, 25.8], [50, 50]];
const BURST = '98,50 82.8,58.8 91.6,74 74,74 74,91.6 58.8,82.8 50,98 41.2,82.8 26,91.6 26,74 8.4,74 17.2,58.8 2,50 17.2,41.2 8.4,26 26,26 26,8.4 41.2,17.2 50,2 58.8,17.2 74,8.4 74,26 91.6,26 82.8,41.2';
// shape draws one of the brand's decorative shapes (flower, burst, bolt, squiggle) as an absolutely placed SVG.
function shape(kind, size, color, style, cls) {
  const s = svgEl('svg', { viewBox: kind === 'squig' ? '0 0 110 30' : '0 0 100 100', width: size, height: kind === 'squig' ? size * 30 / 110 : size, 'aria-hidden': 'true', class: cls || 'shape', style: style || '' });
  if (kind === 'flower') FLOWER.forEach(([cx, cy]) => s.append(svgEl('circle', { cx, cy, r: 22, fill: color })));
  else if (kind === 'burst') s.append(svgEl('polygon', { points: BURST, fill: color }));
  else if (kind === 'bolt') s.append(svgEl('path', { d: 'M58 4 L24 56 H48 L40 96 L76 40 H52 Z', fill: color }));
  else if (kind === 'squig') s.append(svgEl('path', { d: 'M5 15 Q 17.5 0 30 15 T 55 15 T 80 15 T 105 15', fill: 'none', stroke: color, 'stroke-width': 4, 'stroke-linecap': 'round' }));
  return s;
}
// One shape per surface, and each shape means something: flower = start, burst = achievement, bolt = waiting.
const TINT = 'rgba(255,253,248,.55)';
// logoMark is the brand: a flower with a U in its centre, in the space's colour.
function logoMark(color, size) {
  const s = svgEl('svg', { viewBox: '0 0 100 100', width: size || 42, height: size || 42, 'aria-hidden': 'true', class: 'logo-mark' });
  FLOWER.slice(0, 6).forEach(([cx, cy]) => s.append(svgEl('circle', { cx, cy, r: 22, fill: color })));
  s.append(svgEl('circle', { cx: 50, cy: 50, r: 25, fill: color }));
  const t = svgEl('text', { x: 50, y: 51, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 44, 'font-weight': 800, fill: '#17150F', 'font-family': 'Bricolage Grotesque, system-ui, sans-serif' }); t.textContent = 'U';
  s.append(t);
  return s;
}
// celebrate marks a finished job: a burst, and a number that counts up. It never blocks the screen.
function celebrate(n, text) {
  document.querySelectorAll('.yay').forEach((x) => x.remove());
  const big = h('b', {}, typeof n === 'number' ? '0' : n);
  const el = h('div', { class: 'yay', role: 'status' }, shape('burst', 220, 'var(--olive)', '', 'yay-burst'), h('div', { class: 'yay-t' }, big, h('span', {}, text)));
  document.body.append(el);
  if (typeof n === 'number') {
    const t0 = performance.now(), still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const step = (t) => { const k = still ? 1 : Math.min(1, (t - t0) / 700); big.textContent = Math.round(n * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  setTimeout(() => el.classList.add('out'), 1500);
  setTimeout(() => el.remove(), 1900);
}

// ---------- dialogs (in place of the browser's confirm/prompt) ----------
function overlay(content) {
  const prev = document.activeElement;
  const ov = h('div', { class: 'ov', role: 'dialog', 'aria-modal': 'true', onclick: (e) => e.target === ov && close() }, h('div', { class: 'sheet' }, content));
  const close = () => { ov.remove(); document.removeEventListener('keydown', esc); if (prev && prev.focus) prev.focus(); };
  const esc = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', esc);
  ov.close = close;
  document.body.append(ov);
  setTimeout(() => { const f = ov.querySelector('textarea, input, button.btn:not(.ghost)'); if (f) f.focus(); }, 0);
  return ov;
}
function ask(title, body, okLabel = 'Confirm', opts = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; ov.close(); resolve(v); };
    const ov = overlay([h('h2', {}, title), body && h('p', { class: 'mute', style: 'line-height:1.5' }, body),
      h('div', { class: 'row', style: 'margin-top:16px' }, h('button', { class: 'btn grow' + (opts.danger ? ' danger' : ''), onclick: () => finish(true) }, okLabel), h('button', { class: 'btn ghost', onclick: () => finish(false) }, opts.cancel || 'Cancel'))]);
    const obs = new MutationObserver(() => { if (!ov.isConnected) { obs.disconnect(); if (!done) { done = true; resolve(false); } } });
    obs.observe(document.body, { childList: true });
  });
}
function askNote(title, body, okLabel, required, placeholder) {
  return new Promise((resolve) => {
    let done = false;
    const ta = h('textarea', { rows: 3, maxLength: 1000, placeholder: placeholder || 'Write a short note' });
    const err = h('div', { class: 'err-msg' });
    const finish = (v) => { if (done) return; done = true; ov.close(); resolve(v); };
    const ov = overlay([h('h2', {}, title), body && h('p', { class: 'mute', style: 'line-height:1.5' }, body), ta, err,
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn grow', onclick: () => { if (required && !ta.value.trim()) { err.textContent = 'Please write a note first.'; return; } finish(ta.value.trim()); } }, okLabel), h('button', { class: 'btn ghost', onclick: () => finish(null) }, 'Cancel'))]);
    const obs = new MutationObserver(() => { if (!ov.isConnected) { obs.disconnect(); if (!done) { done = true; resolve(null); } } });
    obs.observe(document.body, { childList: true });
  });
}

// ---------- router ----------
const rawRoute = () => location.hash.replace(/^#\/?/, '');
function go(route) { if (rawRoute() === route) render(); else location.hash = '#/' + route; }
window.addEventListener('hashchange', () => { if (isParentRoute()) return viewParentEntry(); if (S.me) render(); });
// A one-click link from the school app is #/l/<admission number>: it signs the parent in, then shows the report.
const isParentRoute = () => /^(parent|l\/)/.test(rawRoute());
function viewParentEntry() {
  const r = rawRoute();
  if (!r.startsWith('l/')) return viewParent();
  return api('POST', '/parent/link', { admission_no: r.slice(2) }).then(() => { P.week = ''; history.replaceState(null, '', location.pathname + '#/parent'); viewParent(); },
    (e) => { history.replaceState(null, '', location.pathname + '#/parent'); viewParentLogin(); toast(e.message, true); });
}

const NAV = {
  teacher: () => [
    { sec: 'MARKS', items: [['dashboard', 'Today', 'home'], ['new', 'New test', 'plus'], ['tests', 'My tests', 'list'], ['updates', 'Updates', 'bell', S.notes.unread]] },
    { sec: 'CLASSES', items: [['reports', 'Weekly reports', 'report'], ['classes', 'My classes', 'users'], ['conduct', 'Merits & demerits', 'star'], ['attendance', 'Attendance', 'cal'], ['notes', 'Notes', 'msg']] },
  ],
  admin: () => [
    { sec: 'WORKSPACE', items: [['a/dashboard', 'Pulse', 'pulse'], ['a/approvals', 'Approvals', 'inbox', S.counts && (S.counts.counts.pending_approvals + S.counts.counts.pending_corrections)], ['a/marks', 'Marks explorer', 'list'], ['a/analysis', 'Weekly analysis', 'chart'], ['a/insights', 'Insights', 'pulse'], ['a/reports', 'Student reports', 'report'], ['a/conduct', 'Merits & demerits', 'star'], ['a/attendance', 'Attendance', 'cal'], ['a/notes', 'Notes', 'msg'], ['a/corrections', 'Corrections log', 'clock']] },
    { sec: 'SCHOOL', items: [['a/classes', 'Classes', 'school'], ['a/students', 'Students', 'student'], ['a/allocations', 'Teacher allocation', 'layers'], ['a/teachers', 'Teachers', 'teacher']] },
    { sec: 'ERP', items: [['a/sync', 'Frappe sync', 'refresh'], ['a/api', 'API keys', 'layers']] },
  ],
};
const TABS = {
  teacher: () => [['dashboard', 'Today', 'home'], ['new', 'New', 'plus'], ['tests', 'Tests', 'list'], ['reports', 'Reports', 'report']],
  admin: () => [['a/dashboard', 'Pulse', 'pulse'], ['a/approvals', 'Approve', 'inbox', S.counts && (S.counts.counts.pending_approvals + S.counts.counts.pending_corrections)], ['a/marks', 'Marks', 'list'], ['a/analysis', 'Analysis', 'chart']],
};
async function signOut() { try { await api('POST', '/auth/logout', {}); } catch (_) {} S.me = null; store.set('rea:get:/me', null); history.replaceState(null, '', location.pathname); viewLogin(); }

// shell: ink rail (desktop) / floating tab bar (phone) + sticky header + content. `bare` hides the header.
// storageBanner warns the admin when the database would be wiped by the next deploy.
function storageBanner() {
  const st = S.counts && S.counts.storage;
  if (!st || st.ok) return null;
  return h('div', { class: 'banner warn', id: 'storage-warn' }, h('b', {}, 'The next deploy will erase UpMark\'s data. '), st.detail, ' Teachers, tests not yet in the SIS, approvals and logs would be lost.');
}
function shellMount(o) {
  const admin = isAdmin();
  document.body.className = admin ? 'sp-admin' : 'sp-teacher';
  const cur = rawRoute() || (admin ? 'a/dashboard' : 'dashboard');
  const active = cur.startsWith('exam/') ? (admin ? 'a/marks' : 'tests') : cur;
  const app = h('div', { class: 'app' });
  const closeMenu = () => app.classList.remove('open');
  const side = h('aside', { class: 'side', 'aria-label': 'Main navigation' },
    h('div', { class: 'brand' }, h('div', { class: 'logo' }, logoMark(admin ? 'var(--lav)' : 'var(--butter)')), h('div', {}, h('b', {}, 'GCM UPMARK'), h('small', {}, admin ? 'ADMIN CONSOLE' : 'MARKS ENTRY'))),
    (admin ? NAV.admin() : NAV.teacher()).map((g) => [h('div', { class: 'navh' }, g.sec), g.items.map(([r, l, ic, badge]) =>
      h('button', { class: 'nav' + (active === r ? ' on' : ''), 'data-route': r, onclick: () => { closeMenu(); go(r); } }, icon(ic), l, badge ? h('span', { class: 'cnt' }, badge) : null))]),
    h('div', { class: 'me' }, h('div', { class: 'avatar' }, (S.me.name || '?')[0].toUpperCase()), h('div', { class: 'grow' }, h('div', { class: 'nm' }, S.me.name), h('small', {}, S.me.mobile || S.me.email)),
      h('button', { class: 'icon-btn', 'aria-label': 'Change theme', title: 'Light / dark', onclick: cycleTheme }, icon('moon')),
      h('button', { class: 'icon-btn', 'aria-label': 'Sign out', title: 'Sign out', onclick: signOut }, icon('logout'))));
  const tabs = h('nav', { class: 'tabbar', 'aria-label': 'Quick navigation' },
    (admin ? TABS.admin() : TABS.teacher()).map(([r, l, ic, badge]) => h('button', { class: active === r ? 'on' : '', 'aria-label': l, onclick: () => go(r) }, icon(ic), h('span', { class: 't' }, l), badge ? h('span', { class: 'cnt' }, badge) : null)),
    h('button', { 'aria-label': 'More', onclick: () => app.classList.add('open') }, icon('menu'), h('span', { class: 't' }, 'More')));
  let top = null;
  if (!o.bare) {
    const search = h('input', { type: 'search', placeholder: admin ? 'Search tests, teachers, classes' : 'Search your tests', 'aria-label': 'Search', value: S.q,
      onkeydown: (e) => { if (e.key === 'Enter') { S.q = e.target.value; go(admin ? 'a/marks' : 'tests'); } } });
    top = h('header', { class: 'top' },
      h('div', { class: 'grow' }, o.sub && h('div', { class: 'sub' }, o.sub), h('h1', {}, o.title)),
      h('div', { class: 'search' }, icon('search'), search), o.cta,
      !admin && h('button', { class: 'icon-btn', 'aria-label': 'Updates' + (S.notes.unread ? ' (' + S.notes.unread + ' new)' : ''), onclick: () => go('updates') }, icon('bell'), S.notes.unread ? h('span', { class: 'dot' }, S.notes.unread) : null));
  }
  add(app, side, h('div', { class: 'scrim', onclick: closeMenu }), h('main', {}, S.offline && h('div', { class: 'offline' }, 'Offline · marks are kept on this phone and sync when you are back online'), top, h('div', { class: o.bare ? '' : 'page', id: 'content' }, o.content)), !o.bare && tabs);
  mount(app);
}
const dateSub = () => new Date().toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const statCard = (ic, value, lbl, desc, tone) => h('div', { class: 'stat' + (tone ? ' ' + tone : '') }, h('div', { class: 'l' }, lbl), h('b', {}, value), desc && h('div', { class: 'd' }, desc));
const greet = () => { const hr = new Date().getHours(); return hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening'; };

async function render() {
  if (isParentRoute()) return viewParentEntry();
  if (!S.me) return viewLogin();
  try {
    S.data = await cachedGet('/me'); S.me = S.data.user;
    if (!S.offline) S.notes = await api('GET', '/notifications').catch(() => S.notes);
    if (isAdmin()) S.counts = await cachedGet('/admin/overview');
    const r = rawRoute();
    if (r.startsWith('exam/')) return openExam(+r.slice(5), { noPush: true });
    const pages = isAdmin()
      ? { 'a/marks': pgAdminMarks, 'a/approvals': pgAdminApprovals, 'a/analysis': pgAdminAnalysis, 'a/reports': pgReports, 'a/corrections': pgAdminCorrections, 'a/classes': pgAdminClasses, 'a/students': pgAdminStudents, 'a/allocations': pgAdminAllocations, 'a/teachers': pgAdminTeachers, 'a/sync': pgAdminSync, 'a/api': pgAdminApi, 'a/insights': pgAdminInsights, 'a/conduct': pgConduct, 'a/attendance': pgAttendance, 'a/notes': pgNotes }
      : { classes: pgClasses, reports: pgReports, new: pgNewTest, tests: () => pgTests(''), drafts: () => pgTests('draft'), updates: pgUpdates, conduct: pgConduct, attendance: pgAttendance, notes: pgNotes };
    const fn = pages[r] || (isAdmin() ? pgAdminDashboard : pgDashboard);
    await fn();
  } catch (e) { if (S.me) shellMount({ title: e.offline ? 'Offline' : 'Something went wrong', content: h('div', { class: 'banner bad' }, e.offline ? 'This page needs a connection. Your Today screen and open marking sheets still work offline.' : e.message) }); }
}

// ---------- sign in (staff WorkCode, or parent admission number) ----------
// loginHero is the poster beside every sign-in form: the school, a still of the product (a marking card, a parent
// report, an approval) and what the app promises. Decorative only, so it is hidden from screen readers.
function loginHero() {
  return h('div', { class: 'lg-hero' }, h('div', { class: 'lg-poster' },
    shape('burst', 320, 'var(--butter)', 'right:-90px;top:-80px', 'shape lg-s1'),
    shape('flower', 240, 'var(--pink)', 'left:-90px;bottom:70px', 'shape lg-s2'),
    shape('squig', 190, '#F4EEE3', 'right:6%;bottom:150px;opacity:.3', 'shape lg-s3'),
    h('div', { class: 'lg-top' },
      h('div', { class: 'mark' }, logoMark('var(--butter)'), h('div', {}, h('b', {}, 'GCM UPMARK'), h('small', {}, 'GCM Convent School'))),
      h('span', { class: 'lg-chip' }, h('i'), 'Works offline')),
    h('div', { class: 'lg-stage', 'aria-hidden': 'true' },
      h('div', { class: 'lg-card c-mark' }, h('div', { class: 'eyebrow' }, 'Roll 14 · 8-A · Hindi'), h('div', { class: 'nm' }, 'Aanya Gill'),
        h('div', { class: 'big' }, '18', h('small', {}, '/20')), h('div', { class: 'keys' }, ['7', '8', '9', '.5'].map((k) => h('span', {}, k)))),
      h('div', { class: 'lg-card c-rep' }, h('div', { class: 'eyebrow' }, 'Class percentile'), h('div', { class: 'big' }, '82'),
        h('div', { class: 'bars' }, [34, 72, 52, 96].map((v) => h('i', { style: 'height:' + v + '%' })))),
      h('div', { class: 'lg-card c-note' }, h('span', { class: 'ni' }, icon('bell')), h('div', {}, h('b', {}, 'Weekly report ready'), h('small', {}, 'Grade 8-A · for 35 families'))),
      h('div', { class: 'lg-card c-ok' }, icon('check'), 'Approved'),
      h('div', { class: 'lg-card c-prog' }, h('b', {}, '35/35'), ' marked')),
    h('div', { class: 'lg-facts' }, [['clock', 'Marks keep saving without signal'], ['msg', 'हिंदी · ਪੰਜਾਬੀ · English'], ['chart', 'Parents get a weekly report']].map(([ic, t]) => h('div', {}, icon(ic), t)))));
}
function viewLogin(step = 'id', ident = '', devCode = '') {
  document.body.className = 'sp-teacher';
  const err = h('div', { class: 'lg-err', role: 'alert' });
  const setErr = (m) => { err.textContent = m || ''; };
  const masked = /@/.test(ident) ? ident.replace(/^(.).*(@.*)$/, '$1•••$2') : '•••••• ' + ident.slice(-4);
  const tabs = h('div', { class: 'lg-tabs', role: 'tablist' }, h('button', { class: 'on', role: 'tab', 'aria-selected': 'true' }, 'Teacher / Admin'), h('button', { role: 'tab', onclick: () => go('parent') }, 'Parent'));
  let form;
  if (step === 'id') {
    const input = h('input', { class: 'lg-input', value: ident, placeholder: 'Mobile number or email', inputmode: 'text', autocomplete: 'username', maxLength: 80, autofocus: true, 'aria-label': 'Mobile number or email' });
    const btn = h('button', { class: 'lg-btn', type: 'submit' }, 'Get my WorkCode', icon('arrow'));
    const submit = async (e) => {
      e && e.preventDefault(); setErr('');
      if (!input.value.trim()) return setErr('Enter your registered mobile number or email.');
      btn.disabled = true; btn.textContent = 'Sending…';
      try { const r = await api('POST', '/auth/request', { identifier: input.value }); viewLogin('code', input.value.trim(), r.dev_code || ''); }
      catch (x) { setErr(x.message); btn.disabled = false; fill(btn, 'Get my WorkCode', icon('arrow')); }
    };
    form = h('form', { class: 'lg-form', onsubmit: submit }, tabs,
      h('div', { class: 'eyebrow lg-hi' }, greet() + ' · Staff sign-in'),
      h('h1', { class: 'disp' }, 'Marks in.', h('br'), 'Worry out.'), h('p', { class: 'lg-sub' }, "GCM Convent School's marks app. Sign in with the mobile number the school has on file."),
      h('label', { class: 'lg-label' }, 'Mobile number or email'), input, err, btn,
      h('p', { class: 'lg-help' }, 'Your 6-digit WorkCode arrives in a few seconds.'));
  } else {
    const boxes = [...Array(6)].map((_, i) => h('input', { class: 'lg-box', inputmode: 'numeric', autocomplete: i === 0 ? 'one-time-code' : 'off', maxLength: 1, 'aria-label': 'WorkCode digit ' + (i + 1) }));
    const btn = h('button', { class: 'lg-btn', type: 'submit' }, 'Verify & sign in');
    const code = () => boxes.map((x) => x.value).join('');
    let busy = false;
    const submit = async (e) => {
      e && e.preventDefault(); if (busy) return; setErr('');
      if (code().length < 6) return setErr('Enter all 6 digits of your WorkCode.');
      busy = true; btn.disabled = true; btn.textContent = 'Verifying…';
      try { await api('POST', '/auth/verify', { identifier: ident, code: code() }); await boot(); }
      catch (x) { setErr(x.message); busy = false; btn.disabled = false; btn.textContent = 'Verify & sign in'; boxes.forEach((b) => { b.value = ''; b.classList.add('bad'); }); boxes[0].focus(); setTimeout(() => boxes.forEach((b) => b.classList.remove('bad')), 600); }
    };
    boxes.forEach((bx, i) => {
      bx.addEventListener('input', () => { bx.value = bx.value.replace(/\D/g, '').slice(-1); if (bx.value && i < 5) boxes[i + 1].focus(); if (code().length === 6) submit(); });
      bx.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !bx.value && i > 0) { boxes[i - 1].focus(); boxes[i - 1].value = ''; } if (e.key === 'ArrowLeft' && i > 0) boxes[i - 1].focus(); if (e.key === 'ArrowRight' && i < 5) boxes[i + 1].focus(); });
      bx.addEventListener('paste', (e) => { const t = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6); if (!t) return; e.preventDefault(); t.split('').forEach((c, k) => { boxes[k].value = c; }); boxes[Math.min(t.length, 5)].focus(); if (t.length === 6) submit(); });
      bx.addEventListener('focus', () => bx.select());
    });
    const resend = h('button', { class: 'lg-link', type: 'button', disabled: true }, '');
    let left30 = 30;
    const tick = () => {
      if (!resend.isConnected) return;
      if (left30 > 0) { resend.disabled = true; resend.textContent = 'Resend in ' + left30 + 's'; left30--; setTimeout(tick, 1000); }
      else { resend.disabled = false; resend.textContent = 'Resend WorkCode'; }
    };
    resend.onclick = async () => {
      setErr(''); resend.disabled = true;
      try { const r = await api('POST', '/auth/request', { identifier: ident }); toast('A new WorkCode has been sent'); left30 = 30; tick(); if (r.dev_code) viewLogin('code', ident, r.dev_code); }
      catch (x) { setErr(x.message); resend.disabled = false; }
    };
    form = h('form', { class: 'lg-form', onsubmit: submit },
      h('h1', { class: 'disp' }, 'Enter your', h('br'), 'WorkCode'), h('p', { class: 'lg-sub' }, 'We sent a 6-digit WorkCode to ', h('b', {}, masked), '. It is valid for 5 minutes.'),
      h('div', { class: 'lg-boxes' }, boxes), err,
      devCode && h('div', { class: 'lg-dev' }, 'Dev mode WorkCode: ', h('b', {}, devCode)),
      btn,
      h('div', { class: 'lg-row' }, h('button', { class: 'lg-link', type: 'button', onclick: () => viewLogin('id', ident) }, 'Change number'), resend));
    setTimeout(() => { tick(); boxes[0].focus(); }, 0);
  }
  mount(h('div', { class: 'lgn' }, loginHero(), h('div', { class: 'lg-panel' }, form, h('div', { class: 'lg-foot' }, 'Trouble signing in? Ask the exam coordinator.'))));
}

// ---------- teacher: Today ----------
const examItem = (e, actions, extra) => h('div', { class: 'li' }, h('div', { class: 'grow' }, testName(e, e.owner_name), extra), h('div', { class: 'row' }, stBadge(e), actions));
const subjOf = (e) => (e.combined ? e.subjects.join(' + ') : e.subjects[0]);
const NOTE_TONE = { approved: ['var(--olive)', 'check'], returned: ['var(--pink)', 'undo'], remark: ['var(--sky)', 'msg'], nudge: ['var(--butter)', 'clock'], weekly_report: ['var(--sky)', 'report'], correction_approved: ['var(--olive)', 'check'], correction_rejected: ['var(--pink)', 'alert'] };
function noteItem(n) {
  const [bg, ic] = NOTE_TONE[n.kind] || ['var(--key)', 'bell'];
  return h('div', { class: 'note' + (n.read ? '' : ' unread'), style: n.exam_id ? 'cursor:pointer' : '', onclick: n.exam_id ? () => openExam(n.exam_id) : null },
    h('span', { class: 'ni', style: 'background:' + bg }, icon(ic)),
    h('div', { class: 'grow' }, h('div', { style: 'font-weight:800' }, n.title), n.body && h('div', { class: 'small mute', style: 'margin-top:2px;line-height:1.4' }, n.body), h('div', { class: 'small mute', style: 'margin-top:4px' }, ago(n.created_at))));
}
async function markNotesRead() { if (S.notes.unread && !S.offline) { try { await api('POST', '/notifications/read', {}); } catch (_) {} } }

async function pgDashboard() {
  const d = S.data, atLimit = d.drafts.length >= d.draft_limit;
  const banner = S.banner; S.banner = '';
  const mine = await cachedGet('/exams?status=draft').then((x) => x.exams.filter((r) => r.exam.owner_id === S.me.id)).catch(() => d.drafts.map((e) => ({ exam: e, graded: 0, total: 0 })));
  const withAdmin = d.recent.filter((e) => e.status === 'locked' && !e.approved_at);
  const approved = d.recent.filter((e) => e.approved_at);
  const left = mine.length;
  const heroDraft = mine[0];
  const hero = heroDraft ? (() => {
    const e = heroDraft.exam, pct = heroDraft.total ? Math.round(heroDraft.graded / heroDraft.total * 100) : 0;
    return h('div', { class: 'tile t-butter hero-card' }, shape('flower', 150, TINT, 'right:-40px;top:-36px'),
      h('div', { style: 'position:relative' }, h('div', { class: 'eyebrow' }, shortCls(e.class_name, e.section) + ' · ' + e.sub_type), h('div', { class: 'ttl' }, subjOf(e))),
      h('div', { style: 'position:relative;display:flex;flex-direction:column;gap:10px' },
        h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('div', { class: 'prog' }, h('div', { style: 'width:' + pct + '%' })), h('b', { class: 'small', style: 'font-variant-numeric:tabular-nums' }, heroDraft.graded + ' / ' + heroDraft.total)),
        h('button', { class: 'go-pill', id: 'continue', onclick: () => openExam(e.id) }, heroDraft.graded ? 'Continue marking' : 'Start marking', h('span', { class: 'arr' }, icon('arrow')))));
  })() : h('div', { class: 'tile t-olive hero-card' }, shape('flower', 150, TINT, 'right:-40px;top:-36px'),
    h('div', { style: 'position:relative' }, h('div', { class: 'eyebrow' }, 'No drafts open'), h('div', { class: 'ttl' }, 'Start a new test')),
    h('button', { class: 'go-pill', id: 'new', style: 'position:relative', onclick: () => go('new') }, 'Set up a test in one screen', h('span', { class: 'arr' }, icon('plus'))));
  const tile2 = mine[1] ? h('button', { class: 'tile t-butter mini', onclick: () => openExam(mine[1].exam.id) },
    h('div', { class: 'eyebrow', style: 'position:relative' }, 'Draft · ' + shortCls(mine[1].exam.class_name, mine[1].exam.section)), h('div', { style: 'position:relative' }, h('div', { class: 'ttl' }, subjOf(mine[1].exam)), h('div', { class: 'small', style: 'font-weight:700;margin-top:4px' }, mine[1].graded + ' / ' + mine[1].total + ' marked')))
    : h('button', { class: 'tile t-sky mini', id: heroDraft ? 'new' : null, disabled: atLimit, onclick: () => go('new') }, shape('flower', 80, TINT, 'right:-20px;bottom:-20px'),
      h('div', { class: 'eyebrow', style: 'position:relative' }, 'New'), h('div', { style: 'position:relative' }, h('div', { class: 'ttl' }, 'Start a test'), h('div', { class: 'small', style: 'font-weight:700;margin-top:4px' }, 'One screen, five taps')));
  const tile3 = withAdmin[0] ? h('button', { class: 'tile t-lav mini', onclick: () => openExam(withAdmin[0].id) }, shape('bolt', 84, TINT, 'right:-10px;bottom:-12px'),
    h('div', { class: 'eyebrow', style: 'position:relative' }, 'With admin · ' + shortCls(withAdmin[0].class_name, withAdmin[0].section)), h('div', { style: 'position:relative' }, h('div', { class: 'ttl' }, subjOf(withAdmin[0])), h('div', { class: 'small', style: 'font-weight:700;margin-top:4px' }, withAdmin.length > 1 ? withAdmin.length + ' sheets waiting' : 'Waiting for approval')))
    : h('button', { class: 'tile t-olive mini', onclick: () => go('tests') }, approved.length ? shape('burst', 84, TINT, 'right:-20px;bottom:-20px') : null,
      h('div', { class: 'eyebrow', style: 'position:relative' }, 'Approved'), h('div', { style: 'position:relative' }, h('div', { class: 'ttl' }, approved.length ? approved.length + ' recent' : 'None yet'), h('div', { class: 'small', style: 'font-weight:700;margin-top:4px' }, 'See all tests')));
  const notes = S.notes.notifications.slice(0, 5);
  // this week, Monday to Sunday: one block per test dated that day (draft = butter, with admin = lavender, approved = olive)
  const now = new Date(), mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const days = [...Array(7)].map((_, i) => {
    const dt = new Date(mon); dt.setDate(mon.getDate() + i);
    const s = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
    return { s, lbl: dt.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2), tests: d.recent.filter((e) => e.date === s) };
  });
  const tone = (e) => (e.status === 'draft' ? 'var(--butter)' : e.approved_at ? 'var(--olive)' : 'var(--lav)');
  const weekN = days.reduce((a, x) => a + x.tests.length, 0);
  const weekCard = h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', { style: 'margin:0' }, 'This week'), h('span', { class: 'small mute', style: 'font-weight:700' }, weekN ? weekN + ' test' + (weekN > 1 ? 's' : '') : 'No tests yet')),
    h('div', { class: 'wk', style: 'margin-top:14px' }, days.map((x) => h('div', { class: 'wd' + (x.s === todayStr() ? ' now' : x.s > todayStr() ? ' future' : ''), title: x.tests.map((e) => e.label).join('\n') },
      h('div', { class: 'bar' }, x.tests.slice(0, 4).map((e) => h('i', { style: 'background:' + tone(e) }))), h('small', {}, x.lbl)))),
    h('div', { class: 'wk-foot' }, [['var(--butter)', 'Draft'], ['var(--lav)', 'With admin'], ['var(--olive)', 'Approved']].map(([c, l]) => h('span', {}, h('i', { style: 'background:' + c }), l))));
  const insightBox = h('div', { style: 'margin-top:14px' });
  if (!S.offline) teacherInsightCard(insightBox);
  shellMount({
    title: left ? left + (left === 1 ? ' sheet' : ' sheets') + ' open' : 'All caught up', sub: dateSub() + ' · ' + greet() + ', ' + S.me.name.split(' ')[0],
    cta: h('button', { class: 'cta', disabled: atLimit, title: atLimit ? 'Lock or discard a sheet first' : '', onclick: () => go('new') }, icon('plus'), h('span', { class: 'lbl' }, 'New test')),
    content: [
      banner && h('div', { class: 'banner bad' }, banner),
      atLimit && h('div', { class: 'banner warn' }, 'You have ' + d.draft_limit + ' sheets open. Lock or discard one to start another test.'),
      h('div', { class: 'cols' },
        h('div', {}, hero, h('div', { class: 'tiles2', style: 'margin-top:12px' }, tile2, tile3),
          h('div', { class: 'card', style: 'margin-top:14px' }, h('div', { class: 'row sp' }, h('h3', {}, 'Recent tests'), h('button', { class: 'btn sm ghost', onclick: () => go('tests') }, 'See all')),
            d.recent.length === 0 ? emptyState('plus', 'Nothing yet. Your first test takes about a minute to set up.', h('button', { class: 'btn sm', onclick: () => go('new') }, 'Start a test')) : d.recent.slice(0, 6).map((e) => examItem(e, [
              e.status === 'draft' && e.owner_id === S.me.id && h('button', { class: 'btn sm quiet', onclick: () => discardDraft(e) }, 'Discard'),
              h('button', { class: 'btn sm' + (e.status === 'draft' ? '' : ' ghost'), onclick: () => openExam(e.id) }, e.status === 'draft' ? 'Open' : 'View')])))),
        h('div', {}, weekCard, insightBox, h('div', { class: 'row sp', style: 'margin:18px 2px 10px' }, h('h3', { class: 'sec-h' }, 'Updates'), S.notes.unread ? h('span', { class: 'badge s-attn' }, S.notes.unread + ' new') : null),
          notes.length ? notes.map(noteItem) : emptyState('bell', 'Approvals, remarks from the admin and weekly report notices show up here.'),
          S.notes.notifications.length > 5 && h('button', { class: 'btn ghost sm', onclick: () => go('updates') }, 'All updates'))),
    ],
  });
  markNotesRead();
}
async function pgUpdates() {
  shellMount({ title: 'Updates', sub: 'Approvals, remarks and weekly reports', content: h('div', { style: 'max-width:720px' }, S.notes.notifications.length ? S.notes.notifications.map(noteItem) : emptyState('bell', 'No updates yet. Approvals and remarks from the admin land here.')) });
  await markNotesRead();
}
async function discardDraft(e) {
  if (!(await ask('Discard this sheet?', e.label + '. Every mark entered in it will be deleted.', 'Discard', { danger: true }))) return;
  try { await api('DELETE', '/exams/' + e.id); store.set(stashKey(e.id), null); toast('Sheet discarded'); render(); } catch (x) { toast(x.message, true); }
}

// ---------- teacher: my classes (Frappe student details) ----------
async function pgClasses() {
  const scope = await cachedGet('/scope');
  const groups = scope.groups;
  const sel = S.clsSel && groups.find((g) => g.class_name === S.clsSel.class_name && g.section === S.clsSel.section) ? S.clsSel : (groups[0] || null);
  const out = h('div');
  const chips = h('div', { class: 'pills' }, groups.map((g) => h('button', { class: 'pill' + (sel && g.class_name === sel.class_name && g.section === sel.section ? ' on' : ''), onclick: () => { S.clsSel = g; render(); } }, g.label)));
  shellMount({ title: 'My classes', sub: 'Student details from the school ERP', content: [
    groups.length === 0 ? h('div', { class: 'card' }, emptyState('school', 'No classes are assigned to you yet. Ask the administrator to assign your classes and subjects.')) : [chips, out]] });
  if (!sel) return;
  const d = await api('GET', '/roster?class_name=' + encodeURIComponent(sel.class_name) + '&section=' + encodeURIComponent(sel.section));
  const cd = await api('GET', '/conduct?class_name=' + encodeURIComponent(sel.class_name) + '&section=' + encodeURIComponent(sel.section)).catch(() => null);
  const conduct = new Map(cd ? cd.students.map((s) => [s.id, s]) : []);
  const pts = (x) => { const c = conduct.get(x.id); return c && c.entries ? h('span', { title: '+' + c.merit + ' merit, −' + c.demerit + ' demerit' }, h('b', { class: c.net < 0 ? 'pd' : 'pm' }, signed(c.net))) : h('span', { class: 'mute' }, '–'); };
  const q = h('input', { placeholder: 'Search name, roll or admission no.', type: 'search' });
  const tbl = h('div');
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    const list = d.students.filter((x) => !t || (x.name + ' ' + x.roll_no + ' ' + x.admission_no).toLowerCase().includes(t));
    const par = (n, m) => (n || m) ? h('div', {}, n || '', m && h('div', { class: 'small mute' }, m)) : h('span', { class: 'mute' }, '-');
    fill(tbl, h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Roll', 'Admission no.', 'Name', 'Conduct', 'Gender', 'Date of birth', 'Father', 'Mother'].map((x) => h('th', {}, x)))),
      h('tbody', {}, list.map((x) => h('tr', {}, h('td', {}, x.roll_no), h('td', {}, x.admission_no), h('td', {}, h('b', {}, x.name)), h('td', { class: 'num' }, pts(x)), h('td', {}, x.gender), h('td', {}, x.dob ? fmtDate(x.dob) : ''), h('td', {}, par(x.father_name, x.father_mobile)), h('td', {}, par(x.mother_name, x.mother_mobile))))))));
  };
  q.oninput = draw;
  fill(out, h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('div', {}, h('b', {}, sel.label), h('div', { class: 'small mute' }, d.students.length + ' students · You teach ' + (d.subjects.join(', ') || '-') + ' · ' + (d.frappe_configured ? 'Synced from Frappe' + (d.last_sync ? ' ' + fmtTs(d.last_sync) : '') : 'Frappe not configured'))),
    h('div', { class: 'row' }, cd && h('button', { class: 'btn ghost', onclick: () => { CS.group = { class_name: sel.class_name, section: sel.section }; go('conduct'); } }, icon('star'), 'Merits & demerits'), h('button', { class: 'btn', onclick: () => go('new') }, 'Start a test'))), h('div', { style: 'margin:12px 0' }, q), tbl));
  draw();
}

// ---------- teacher: tests list ----------
async function pgTests(status0) {
  let status = status0; const q = S.q; S.q = '';
  const out = h('div'); const qIn = h('input', { type: 'search', placeholder: 'Filter by class, subject, test', value: q });
  const pillRow = h('div', { class: 'row' });
  const load = async () => {
    const d = await cachedGet('/exams?status=' + status + '&q=' + encodeURIComponent(qIn.value));
    fill(pillRow, [['', 'All'], ['draft', 'Draft'], ['locked', 'Sent']].map(([v, l]) => h('button', { class: 'pill sm' + (status === v ? ' on' : ''), onclick: () => { status = v; load(); } }, l)));
    fill(out, d.exams.length === 0 ? emptyState('search', qIn.value ? 'No tests match “' + qIn.value + '”.' : 'No tests here yet.', h('button', { class: 'btn sm', onclick: () => go('new') }, 'Start a test')) : h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Test', 'Teacher', 'Marked', 'Status', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.exams.map((r) => h('tr', { class: 'click', onclick: () => openExam(r.exam.id) }, h('td', {}, testName(r.exam)), h('td', {}, r.exam.owner_name), h('td', { class: 'num' }, r.graded + ' / ' + r.total), h('td', {}, stBadge(r.exam)), h('td', { class: 'go' }, icon('arrow'))))))));
  };
  qIn.addEventListener('input', () => { clearTimeout(qIn.t); qIn.t = setTimeout(load, 200); });
  shellMount({ title: status0 === 'draft' ? 'Open sheets' : 'My tests', sub: 'Tests in your classes and subjects', content: [h('div', { class: 'row', style: 'margin-bottom:14px' }, h('div', { class: 'grow' }, qIn), pillRow), h('div', { class: 'card' }, out)] });
  await load();
}

// ---------- teacher: new test on one screen ----------
const C = {};
async function pgNewTest() {
  const scope = await cachedGet('/scope'); S.scope = scope;
  Object.assign(C, { group: scope.groups.length === 1 ? scope.groups[0] : null, sub_type: null, category: null, date: todayStr(), topic: '', subjects: [], combined: false, total: 20, custom: false, split: false, comps: [{ name: 'Theory', max: 80 }, { name: 'Practical', max: 20 }] });
  const body = h('div', { class: 'nt' });
  const startBtn = h('button', { class: 'btn', id: 'start' }, 'Start marking', icon('arrow'));
  const sumText = h('div', { class: 'grow' });
  const ready = () => C.group && C.sub_type && C.date && C.subjects.length >= (C.combined ? 2 : 1) && (C.split ? C.comps.every((c) => c.name.trim() && c.max > 0) : C.total > 0);
  const summary = () => {
    const parts = [C.group && C.group.label, C.sub_type, C.subjects.join(' + '), C.topic.trim(), C.date && (C.date === todayStr() ? 'Today' : fmtDate(C.date)), C.split ? '/' + C.comps.reduce((a, c) => a + (c.max || 0), 0) : '/' + C.total].filter(Boolean);
    sumText.textContent = parts.join(' · ');
    startBtn.disabled = !ready();
  };
  const sec = (n, title, done, ...kids) => h('section', { class: 'step' + (done ? ' done' : '') }, h('div', { class: 'num' }, done ? icon('check') : String(n)), h('div', { class: 'grow' }, h('label', { class: 'f' }, title), kids));
  const pvTopic = h('div', { class: 'pv-topic' });
  const outOf = () => (C.split ? C.comps.reduce((a, c) => a + (c.max || 0), 0) : C.total);
  // preview: what the marking card will say, filling in as the teacher picks
  const preview = () => {
    const g = C.group, ph = (v, txt) => (v ? h('span', {}, v) : h('span', { class: 'ghost-txt' }, txt));
    return h('aside', { class: 'tile t-butter nt-pv', 'aria-label': 'Preview' }, shape('flower', 170, TINT, 'right:-50px;top:-50px'),
      h('div', { class: 'eyebrow' }, 'Your sheet'),
      h('div', { class: 'pv-cls' }, ph(g && g.label, 'Class'), ' · ', ph(C.sub_type, 'Test')),
      h('div', { class: 'ttl' }, ph(C.subjects.join(' + '), 'Subject')), (fill(pvTopic, C.topic.trim()), pvTopic),
      h('div', { class: 'small', style: 'font-weight:700;margin-top:6px' }, (C.date === todayStr() ? 'Today' : fmtDate(C.date)) + (g ? ' · ' + g.students + ' students' : '')),
      h('div', { class: 'pv-score' }, h('small', {}, 'Out of'), num(outOf())));
  };
  const draw = () => {
    const g = C.group;
    const dt = h('input', { type: 'date', value: C.date, max: todayStr(), style: 'max-width:200px', 'aria-label': 'Test date', onchange: (e) => { C.date = e.target.value; draw(); } });
    const typeChip = (t, cat) => h('button', { class: 'pill' + (C.sub_type === t ? ' on' : ''), onclick: () => { C.sub_type = t; C.category = cat; draw(); } }, t);
    fill(body, h('div', {},
      sec(1, 'Class', !!g, scope.groups.length === 0 ? h('div', { class: 'banner' }, 'No classes are assigned to you yet. Ask the administrator.') :
        h('div', { class: 'pills' }, scope.groups.map((x) => h('button', { class: 'pill' + (g === x ? ' on' : ''), onclick: () => { C.group = x; C.subjects = []; draw(); } }, x.label, h('span', { class: 'small', style: 'margin-left:8px;opacity:.7' }, x.students))))),
      sec(2, 'Test', !!C.sub_type, h('div', { class: 'pills' }, scope.formative.map((t) => typeChip(t, 'Formative'))), h('div', { class: 'pills', style: 'margin-top:0' }, scope.summative.map((t) => typeChip(t, 'Summative')))),
      sec(3, 'Date', !!C.date, h('div', { class: 'pills' },
        h('button', { class: 'pill' + (C.date === todayStr() ? ' on' : ''), onclick: () => { C.date = todayStr(); draw(); } }, 'Today'),
        h('button', { class: 'pill' + (C.date === todayStr(-1) ? ' on' : ''), onclick: () => { C.date = todayStr(-1); draw(); } }, 'Yesterday'), dt)),
      sec(4, 'Subject', C.subjects.length >= (C.combined ? 2 : 1), !g ? h('div', { class: 'mute small' }, 'Pick a class first.') : [
        h('div', { class: 'pills' }, g.subjects.map((s) => h('button', { class: 'pill' + (C.subjects.includes(s) ? ' on' : ''), onclick: () => { if (C.combined) C.subjects = C.subjects.includes(s) ? C.subjects.filter((x) => x !== s) : [...C.subjects, s]; else C.subjects = [s]; draw(); } }, s)),
          g.subjects.length > 1 && h('button', { class: 'pill' + (C.combined ? ' on' : ''), style: 'border-style:dashed', onclick: () => { C.combined = !C.combined; if (!C.combined) C.subjects = C.subjects.slice(0, 1); draw(); } }, C.combined ? 'Combined test: on' : 'Combine subjects')),
        C.combined && h('div', { class: 'small mute' }, 'Pick two or more subjects for one combined test.')]),
      sec(5, 'Out of', C.split ? C.comps.every((c) => c.name.trim() && c.max > 0) : C.total > 0, h('div', { class: 'pills' },
        !C.split && [10, 20, 25, 50, 80, 100].map((m) => h('button', { class: 'pill' + (!C.custom && C.total === m ? ' on' : ''), onclick: () => { C.total = m; C.custom = false; draw(); } }, m)),
        !C.split && h('button', { class: 'pill' + (C.custom ? ' on' : ''), onclick: () => { C.custom = true; draw(); } }, 'Other'),
        h('button', { class: 'pill' + (C.split ? ' on' : ''), style: 'border-style:dashed', onclick: () => { C.split = !C.split; draw(); } }, C.split ? 'Split into parts: on' : 'Split into parts')),
        C.custom && !C.split && h('input', { inputmode: 'decimal', placeholder: 'Maximum marks, e.g. 25 or 12.5', value: num(C.total), style: 'max-width:280px', oninput: (e) => { C.total = parseFloat(e.target.value) || 0; summary(); } }),
        C.split && h('div', { class: 'card' }, C.comps.map((c, i) => h('div', { class: 'row', style: 'margin:6px 0;flex-wrap:nowrap' },
          h('input', { value: c.name, placeholder: 'Part', maxLength: 60, style: 'flex:2', oninput: (e) => { c.name = e.target.value; summary(); } }),
          h('input', { value: num(c.max), placeholder: 'Max', inputmode: 'decimal', style: 'flex:1', oninput: (e) => { c.max = parseFloat(e.target.value) || 0; summary(); } }),
          C.comps.length > 2 && h('button', { class: 'btn sm ghost', 'aria-label': 'Remove part', onclick: () => { C.comps.splice(i, 1); draw(); } }, '✕'))),
          h('button', { class: 'btn sm ghost', disabled: C.comps.length >= 8, onclick: () => { C.comps.push({ name: '', max: 5 }); draw(); } }, 'Add part'))),
      // optional: which chapter or topic the test covered, shown on the sheet, in reports and to parents
      sec(6, 'Chapter or topic (optional)', !!C.topic.trim(), h('input', { id: 'topic', placeholder: 'e.g. Ch. 4 Fractions, or Poem: The Brook', maxLength: 120, value: C.topic, 'aria-label': 'Chapter or topic', style: 'margin:8px 0 6px',
        oninput: (e) => { C.topic = e.target.value; summary(); fill(pvTopic, C.topic.trim()); const st = e.target.closest('.step'), on = !!C.topic.trim(); if (st.classList.contains('done') !== on) { st.classList.toggle('done', on); fill(st.querySelector('.num'), on ? icon('check') : '6'); } } })),
      h('div', { class: 'sum' }, sumText, startBtn)), preview());
    summary();
  };
  startBtn.onclick = async () => {
    if (!ready()) return;
    startBtn.disabled = true;
    try {
      const r = await api('POST', '/exams/resolve', reqBody());
      if (r.state === 'existing') { toast('This test already exists. Opening it.'); return openExam(r.exam_id); }
      const out = await api('POST', '/exams', { ...reqBody(), split: C.split, max_total: C.total, components: C.split ? C.comps : [] });
      openExam(out.exam_id);
    } catch (e) { startBtn.disabled = false; if (e.data && e.data.code === 'draft_limit') { S.banner = e.message; go('dashboard'); } else toast(e.message, true); }
  };
  draw();
  shellMount({ title: 'New test', sub: 'Everything on one screen', content: body });
}
const reqBody = () => ({ class_name: C.group.class_name, section: C.group.section, category: C.category, sub_type: C.sub_type, date: C.date, topic: C.topic, subjects: [...C.subjects].sort(), combined: C.combined });

// ---------- workspace (grading) ----------
const keyOf = (sid, subj) => sid + '|' + subj;
function checkField(str, max) {
  if (str === '' || str == null) return { empty: true, ok: true };
  if (/^-/.test(str)) return { ok: false, msg: 'Marks cannot be negative' };
  if (!/^\d+\.?$|^\d+\.(0|00|5|50|25|75)$/.test(str)) return { ok: false, msg: 'Use whole, .25, .5 or .75 marks only' };
  const v = parseFloat(str);
  if (v > max) return { ok: false, msg: 'Maximum is ' + max };
  return { ok: true, v };
}
// running total of one subject's parts while the teacher types; only valid parts count.
const fmtMark = (n) => String(+n.toFixed(2));
function partsTotal(e, comps) {
  let sum = 0, filled = 0, bad = false;
  comps.forEach((c, i) => { const k = checkField(e.comps[i], c.max); if (!k.ok) bad = true; else if (!k.empty) { sum += k.v; filled++; } });
  const max = comps.reduce((a, c) => a + c.max, 0);
  return { sum, max, filled, all: filled === comps.length, bad, text: fmtMark(sum) };
}
// next fraction for the keypad's fraction key, in order: .25 -> .5 -> .75 -> back to .25
const nextFrac = (v) => ({ 25: '5', 5: '75', 75: '25' })[(v || '').split('.')[1]] || '25';
let autosaveT = null, wsKeys = null;
async function openExam(id, opts = {}) {
  try {
    let d;
    try { d = await api('GET', '/exams/' + id); store.set('rea:exam:' + id, JSON.stringify(d)); }
    catch (e) { const c = e.offline && store.get('rea:exam:' + id); if (!c) throw e; d = JSON.parse(c); S.offline = true; toast('Offline: working from the copy on this phone'); }
    const ex = d.exam;
    W = { exam: ex, id, roster: d.roster, vis: d.visible_subjects, entries: {}, dirty: new Set(), pending: new Set(d.pending_corrections.map((p) => keyOf(p.student_id, p.subject))),
      sync: d.sync, locked: ex.status === 'locked', mode: window.innerWidth >= 900 ? 'table' : 'card', sort: 'roll', q: '', ungraded: false, subj: d.visible_subjects[0], studentWise: false, idx: 0, af: 0, missing: new Set(), listIds: [], qtStart: null };
    for (const e of d.entries) W.entries[keyOf(e.student_id, e.subject)] = { status: e.status, comps: e.comps.map(num) };
    if (!W.locked) {
      try {
        const st = JSON.parse(store.get(stashKey(id)) || 'null');
        if (st) { let n = 0; for (const [k, v] of Object.entries(st)) { const [sid, ...rest] = k.split('|'); if (W.roster.some((s) => String(s.id) === sid) && W.vis.includes(rest.join('|'))) { W.entries[k] = v; W.dirty.add(k); n++; } } if (n) toast('Restored ' + n + ' unsaved mark' + (n === 1 ? '' : 's') + ' from this device'); }
      } catch (_) {}
      const first = W.roster.findIndex((s) => !W.vis.every((sub) => entryState(s.id, sub) === 'done'));
      W.idx = Math.max(0, first);
    }
    if (!opts.noPush && rawRoute() !== 'exam/' + id) history.pushState(null, '', '#/exam/' + id);
    rebuildList(); viewWorkspace();
    clearInterval(autosaveT);
    autosaveT = setInterval(() => { if (W && W.id === id && W.dirty.size && navigator.onLine) saveDraft(true); }, 20000);
  } catch (e) { toast(e.message, true); if (!W) go(isAdmin() ? 'a/dashboard' : 'dashboard'); }
}
const scopeSubjects = () => (W.exam.combined && !W.studentWise ? [W.subj] : W.vis);
function entry(sid, subj) {
  const k = keyOf(sid, subj);
  if (!W.entries[k]) W.entries[k] = { status: '', comps: W.exam.components.map(() => '') };
  return W.entries[k];
}
function entryState(sid, subj) { // 'done' | 'partial' | 'empty' | 'bad'
  const e = W.entries[keyOf(sid, subj)];
  if (!e) return 'empty';
  if (e.status) return 'done';
  let filled = 0;
  for (let i = 0; i < e.comps.length; i++) { const c = checkField(e.comps[i], W.exam.components[i].max); if (!c.ok) return 'bad'; if (!c.empty) filled++; }
  return filled === e.comps.length ? 'done' : filled ? 'partial' : 'empty';
}
const studentDone = (sid) => scopeSubjects().every((s) => entryState(sid, s) === 'done');
function stash() {
  try {
    const o = {}; for (const k of W.dirty) o[k] = W.entries[k];
    store.set(stashKey(W.id), W.dirty.size ? JSON.stringify(o) : null);
  } catch (_) {}
}
function touch(sid, subj) { W.dirty.add(keyOf(sid, subj)); W.missing.delete(sid); stash(); updateProgress(); }
function rebuildList() {
  let l = W.roster.slice();
  const q = W.q.trim().toLowerCase();
  if (q) l = l.filter((s) => s.roll_no.toLowerCase() === q || s.roll_no.toLowerCase().startsWith(q) || s.admission_no.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  const cmp = { roll: (a, b) => a.roll_sort - b.roll_sort || a.name.localeCompare(b.name), adm: (a, b) => a.admission_no.localeCompare(b.admission_no, undefined, { numeric: true }), name: (a, b) => a.name.localeCompare(b.name) }[W.sort];
  l.sort(cmp);
  if (W.ungraded) l = l.filter((s) => !studentDone(s.id));
  W.listIds = l.map((s) => s.id);
  W.idx = Math.min(W.idx, W.listIds.length);
}
const stById = (id) => W.roster.find((s) => s.id === id);
function fieldsFor() { const f = []; for (const s of scopeSubjects()) W.exam.components.forEach((c, ci) => f.push({ subj: s, ci, comp: c })); return f; }
function updateProgress() {
  const el = document.getElementById('prog'); if (!el) return;
  const done = W.roster.filter((s) => studentDone(s.id)).length;
  el.textContent = done + ' / ' + W.roster.length;
  const all = W.roster.length > 0 && done === W.roster.length;
  el.classList.toggle('full', all);
  if (all && !W.locked && W.prevDone != null && W.prevDone < done) celebrate(done, 'of ' + done + ' marked. Whole class done');
  W.prevDone = done;
  const sv = document.getElementById('savebtn'); if (sv) sv.textContent = W.dirty.size ? 'Save (' + W.dirty.size + ')' : 'Saved';
}
const groupLabelJS = (ex) => label(ex.class_name, ex.section);
function viewWorkspace() {
  const ex = W.exam;
  const title = shortCls(ex.class_name, ex.section) + ' · ' + (ex.combined ? ex.subjects.join(' + ') : ex.subjects[0]);
  const seg = h('div', { class: 'seg' },
    h('button', { class: W.mode === 'card' ? 'on' : '', 'aria-label': 'Card view', onclick: () => { W.mode = 'card'; rebuildList(); viewWorkspace(); } }, h('span', { class: 'lg' }, 'Cards'), h('span', { class: 'sh' }, icon('card'))),
    h('button', { class: W.mode === 'table' ? 'on' : '', 'aria-label': 'Table view', onclick: () => { W.mode = 'table'; rebuildList(); viewWorkspace(); } }, h('span', { class: 'lg' }, 'Table'), h('span', { class: 'sh' }, icon('table'))));
  const ctx = h('div', { class: 'ctx' },
    h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: leaveWorkspace }, icon('back')),
      h('div', { class: 'grow' }, h('div', { class: 't', title: ex.label }, title), h('div', { class: 'st2' }, ex.sub_type + (ex.topic ? ' · ' + ex.topic : '') + ' · ' + fmtDate(ex.date) + ' · out of ' + ex.max_total + (W.locked ? '' : ' · saved on this device'))),
      h('div', { class: 'p', id: 'prog' })),
    h('div', { class: 'row sp', style: 'margin-top:10px' }, seg,
      h('div', { class: 'row', style: 'gap:6px' },
        // on a phone Cards / Table, History, Print and Change split are icons, so the whole row fits on one line
        h('button', { class: 'pill sm ib', 'aria-label': 'History', title: 'History', onclick: () => showTimeline() }, h('span', { class: 'lg' }, 'History'), h('span', { class: 'sh' }, icon('clock'))),
        h('button', { class: 'pill sm ib', id: 'printbtn', 'aria-label': 'Print or save as PDF', title: 'Print or save as PDF', onclick: printMarksheet }, h('span', { class: 'lg' }, 'Print / PDF'), h('span', { class: 'sh' }, icon('printer'))),
        W.locked ? null : [
          // only the teacher who started the test (or an admin) may change its split; the server checks this too
          (isAdmin() || ex.owner_id === S.me.id) && h('button', { class: 'pill sm ib', id: 'splitbtn', 'aria-label': 'Change split', title: 'Change how the marks are split', onclick: changeSplit }, h('span', { class: 'lg' }, 'Change split'), h('span', { class: 'sh' }, icon('split'))),
          h('button', { class: 'pill sm', id: 'savebtn', onclick: () => saveDraft(false) }, 'Saved'),
          h('button', { class: 'btn sm', id: 'lockbtn', onclick: finalize }, h('span', { class: 'lg' }, 'Lock & send to admin'), h('span', { class: 'sh' }, 'Lock'))])));
  const qIn = h('input', { type: 'search', placeholder: 'Jump to roll no., admission no. or name', value: W.q, oninput: (e) => { W.q = e.target.value; W.idx = 0; rebuildList(); renderBody(); } });
  const sortSel = h('select', { class: 'sortsel', onchange: (e) => { W.sort = e.target.value; rebuildList(); renderBody(); }, 'aria-label': 'Sort order' },
    [['roll', 'Roll no.'], ['adm', 'Admission no.'], ['name', 'A–Z']].map(([v, l]) => h('option', { value: v, selected: W.sort === v }, l)));
  const skip = h('button', { class: 'pill sm' + (W.ungraded ? ' on' : ''), id: 'skip', onclick: () => { W.ungraded = !W.ungraded; W.idx = 0; rebuildList(); document.getElementById('skip').classList.toggle('on', W.ungraded); renderBody(); } }, h('span', { class: 'lg' }, 'Unmarked only'), h('span', { class: 'sh' }, 'Unmarked'));
  const tools = h('div', { class: 'toolbar' }, qIn, sortSel, skip);
  if (ex.combined && W.vis.length > 0) {
    tools.append(h('button', { class: 'pill sm' + (W.studentWise ? ' on' : ''), onclick: () => { W.studentWise = !W.studentWise; rebuildList(); viewWorkspace(); } }, W.studentWise ? 'Student-wise' : 'Subject-wise'));
    if (!W.studentWise) W.vis.forEach((s) => tools.append(h('button', { class: 'pill sm' + (W.subj === s ? ' on' : ''), onclick: () => { W.subj = s; W.af = 0; rebuildList(); viewWorkspace(); } }, s)));
  }
  shellMount({ bare: true, content: [ctx, statusBar(), tools, h('div', { id: 'body' }), h('div', { id: 'pad' })] });
  document.body.classList.add('ws');
  renderBody(); updateProgress();
  if (wsKeys) document.removeEventListener('keydown', wsKeys);
  wsKeys = workspaceKeys; document.addEventListener('keydown', wsKeys);
}
// statusBar says where the sheet stands. Teachers never send results to parents: approval puts them in the weekly report.
function statusBar() {
  const ex = W.exam, admin = isAdmin();
  const returned = !W.locked && S.notes.notifications.find((n) => n.exam_id === W.id && n.kind === 'returned');
  if (returned) return h('div', { class: 'banner warn', style: 'margin:0 16px 8px' }, h('b', {}, 'Sent back by the admin: '), returned.body);
  if (!W.locked) return null;
  if (!ex.approved_at) {
    return h('div', { class: 'banner wait', style: 'margin:0 16px 8px' }, h('div', { class: 'row sp' },
      h('div', { class: 'grow' }, h('b', {}, 'With admin. '), admin ? 'Check the marks, then approve or send the sheet back.' : 'Waiting for approval. Tap a student to ask for a correction.'),
      admin && h('div', { class: 'row' },
        h('button', { class: 'btn sm', onclick: async () => { try { await api('POST', '/admin/exams/' + W.id + '/approve', {}); celebrate('Approved', 'In the parents\' weekly report'); openExam(W.id, { noPush: true }); } catch (e) { toast(e.message, true); } } }, 'Approve'),
        h('button', { class: 'btn sm ghost', onclick: async () => { const n = await askNote('Send back to teacher', 'The sheet opens again for the teacher, with your note.', 'Send back', true, 'What should the teacher fix?'); if (n == null) return; try { await api('POST', '/admin/exams/' + W.id + '/return', { note: n }); toast('Sent back'); openExam(W.id, { noPush: true }); } catch (e) { toast(e.message, true); } } }, 'Send back'))));
  }
  return h('div', { class: 'banner ok', style: 'margin:0 16px 8px' }, h('b', {}, 'Approved. '), 'These marks are in the parents\' weekly report. ' + (admin ? 'Click a student to change a score.' : 'Tap a student to ask for a correction.'));
}
async function leaveWorkspace() {
  if (W && W.dirty.size) {
    if (navigator.onLine && await saveDraft(true)) { /* saved */ }
    else if (!(await ask('Leave this sheet?', 'Some marks are not on the server yet. They stay on this device and sync next time you are online.', 'Leave', { cancel: 'Stay' }))) return;
  }
  clearInterval(autosaveT); document.removeEventListener('keydown', wsKeys); wsKeys = null;
  W = null; go(isAdmin() ? 'a/marks' : 'dashboard');
}
function renderBody() { W.mode === 'card' ? renderCard() : renderTable(); }

// keyboard: digits / . / Backspace / Enter / A / E in card view; works with a desktop keyboard as well as the keypad.
function workspaceKeys(e) {
  if (!W || W.locked || W.mode !== 'card' || document.querySelector('.ov')) return;
  const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const s = stById(W.listIds[W.idx]); if (!s) return;
  if (/^[0-9]$/.test(e.key)) { e.preventDefault(); typeKey(e.key); }
  else if (e.key === '.') { e.preventDefault(); typeKey('frac'); }
  else if (e.key === 'Backspace') { e.preventDefault(); typeKey('⌫'); }
  else if (e.key === 'Enter') { e.preventDefault(); advance(); }
  else if (e.key === 'a' || e.key === 'A') { e.preventDefault(); setStatus(s.id, 'AB', true); }
  else if (e.key === 'e' || e.key === 'E') { e.preventDefault(); setStatus(s.id, 'EX', true); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepCard(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepCard(1); }
}

// ---- card view ----
function rollStrip() {
  const ids = W.listIds;
  const strip = h('div', { class: 'rstrip', role: 'list', 'aria-label': 'Students' }, ids.map((id, i) => {
    const s = stById(id), st = scopeSubjects().map((sub) => entryState(id, sub));
    const cls = i === W.idx ? 'cur' : st.includes('bad') ? 'bad' : st.every((x) => x === 'done') ? 'done' : '';
    return h('button', { class: cls, role: 'listitem', 'aria-label': 'Roll ' + s.roll_no + ' ' + s.name, onclick: () => { W.idx = i; W.af = 0; renderCard(); } }, s.roll_no || i + 1);
  }));
  setTimeout(() => { const c = strip.querySelector('.cur'); if (c) strip.scrollLeft = c.offsetLeft - strip.clientWidth / 2 + c.clientWidth / 2; }, 0);
  return strip;
}
function renderCard() {
  const body = document.getElementById('body'), pad = document.getElementById('pad');
  const ids = W.listIds;
  if (ids.length === 0) { fill(pad); return fill(body, h('div', { class: 'deck' }, W.ungraded ? emptyState('check', 'Everyone is marked.') : emptyState('search', 'No student matches your search.'))); }
  if (W.idx >= ids.length) {
    const left = W.roster.filter((s) => !studentDone(s.id)).length;
    fill(pad);
    return fill(body, rollStrip(), h('div', { class: 'deck', style: 'padding-bottom:60px' }, h('div', { class: 'tile ' + (left ? 't-pink' : 't-olive'), style: 'text-align:center;padding:28px' }, !left && shape('burst', 150, TINT, 'right:-40px;top:-40px'),
      h('div', { class: 'disp', style: 'font-size:2.6rem;position:relative' }, left ? left + ' left' : 'All marked'), h('p', { style: 'position:relative;font-weight:600' }, left ? left + ' student' + (left > 1 ? 's are' : ' is') + ' still unmarked.' : 'Every student has a mark, AB or EX.'),
      h('div', { class: 'row', style: 'justify-content:center;position:relative' },
        left > 0 && h('button', { class: 'btn', onclick: () => { W.ungraded = true; W.idx = 0; rebuildList(); viewWorkspace(); } }, 'Show unmarked'),
        !left && !W.locked && h('button', { class: 'btn', onclick: finalize }, 'Lock & send to admin'),
        h('button', { class: 'btn quiet', style: 'color:#17150F', onclick: () => { W.idx = 0; renderCard(); } }, 'Back to first')))));
  }
  const s = stById(ids[W.idx]);
  const fields = fieldsFor();
  W.af = Math.min(W.af, fields.length - 1);
  const stat = scopeSubjects().length === 1 ? entry(s.id, scopeSubjects()[0]).status : '';
  const dim = scopeSubjects().every((sub) => entry(s.id, sub).status) ? ' dim' : '';
  const pendingKey = scopeSubjects().some((sub) => W.pending.has(keyOf(s.id, sub)));
  const single = fields.length === 1;
  const full = single && !stat && entry(s.id, fields[0].subj).comps[fields[0].ci] === String(fields[0].comp.max);
  const rows = fields.map((f, i) => {
    const e = entry(s.id, f.subj), val = e.comps[f.ci], chk = checkField(val, f.comp.max);
    const lbl = [W.exam.combined ? f.subj : '', W.exam.split ? f.comp.name : ''].filter(Boolean).join(' · ');
    return h('div', {}, h('div', { class: 'field' }, lbl && h('span', { class: 'lbl' }, lbl),
      h('button', { class: 'box' + (i === W.af && !W.locked ? ' act' : '') + (!chk.ok ? ' err' : '') + (!e.status && val === '' ? ' empty' : ''), 'aria-label': (lbl || 'Mark') + ' for ' + s.name, onclick: () => { if (W.locked) return correctionModal(s); W.af = i; renderCard(); } },
        e.status ? e.status : (val === '' ? '–' : val)), h('span', { class: 'den' }, '/' + f.comp.max)),
      !chk.ok && h('div', { class: 'err-msg' }, chk.msg));
  });
  if (W.exam.split) for (const sub of scopeSubjects()) {
    const e = entry(s.id, sub); if (e.status) continue;
    const t = partsTotal(e, W.exam.components);
    rows.push(h('div', { class: 'ptot' + (t.all && !t.bad ? ' done' : ''), 'aria-live': 'polite' },
      h('span', { class: 'lbl' }, (W.exam.combined ? sub + ' · ' : '') + 'Total'), h('b', {}, t.filled ? t.text : '–'), h('span', { class: 'den' }, '/' + fmtMark(t.max)),
      !t.all && t.filled > 0 && h('span', { class: 'mute small' }, t.filled + ' of ' + W.exam.components.length + ' parts')));
  }
  const card = h('div', { class: 'sc' + dim + (full ? ' full' : '') + (single ? '' : ' multi') },
    shape('burst', 260, 'var(--butter)', '', 'burst'),
    h('div', { class: 'roll', style: 'position:relative' }, 'Roll ' + s.roll_no + ' · Adm. ' + s.admission_no + ' · ' + (W.idx + 1) + ' of ' + ids.length), h('div', { class: 'nm' }, s.name),
    pendingKey && h('span', { class: 'badge s-wait', style: 'position:relative' }, 'Correction requested'), rows,
    !W.locked && h('div', { class: 'qs' }, [['AB', 'Absent', 'ab'], ['EX', 'Exempt', 'ex']].map(([st, l, c]) => h('button', { class: 'pill ' + c + (stat === st ? ' on' : ''), onclick: () => setStatus(s.id, st, true) }, l))),
    W.locked && h('button', { class: 'btn', style: 'margin-top:14px;position:relative', onclick: () => correctionModal(s) }, isAdmin() ? 'Change this score' : 'Ask for a correction'));
  fill(body, rollStrip(), h('div', { class: 'deck' }, card));
  if (W.locked) return fill(pad, h('div', { class: 'foot' }, h('button', { class: 'btn ghost', onclick: () => stepCard(-1) }, 'Previous'), h('button', { class: 'btn', onclick: () => stepCard(1) }, 'Next')));
  const key = (lab, fn, aria) => h('button', { class: 'k', 'aria-label': aria || lab, onclick: fn }, lab);
  const last = W.af >= fields.length - 1;
  const nxt = stById(ids[W.idx + 1]);
  fill(pad, h('div', { class: 'pad' },
    h('div', { class: 'grid' }, ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => key(d, () => typeKey(d))), key('.' + nextFrac(entry(s.id, fields[W.af].subj).comps[fields[W.af].ci]), () => typeKey('frac'), 'Fraction: tap for .25, again for .5, again for .75'), key('0', () => typeKey('0')), key('⌫', () => typeKey('⌫'), 'Delete')),
    h('div', { class: 'next' }, h('button', { class: 'btn ghost', 'aria-label': 'Previous student', onclick: () => stepCard(-1) }, icon('back')),
      h('button', { class: 'btn', id: 'nextbtn', onclick: advance }, last ? (nxt ? 'Next · Roll ' + nxt.roll_no : 'Finish') : 'Next part'))));
}
function stepCard(d) { W.idx = Math.max(0, Math.min(W.listIds.length, W.idx + d)); W.af = 0; renderCard(); }
function typeKey(k) {
  const s = stById(W.listIds[W.idx]); if (!s) return;
  const f = fieldsFor()[W.af]; const e = entry(s.id, f.subj);
  if (e.status) { e.status = ''; }
  let v = e.comps[f.ci];
  if (k === '⌫') v = v.includes('.') ? v.split('.')[0] : v.slice(0, -1);
  else if (k === 'frac') v = (v.split('.')[0] || '0') + '.' + nextFrac(v);
  else { if (v.length >= 6 || v.includes('.')) return; v = v === '0' ? k : v + k; }
  e.comps[f.ci] = v; touch(s.id, f.subj); renderCard();
}
function advance() {
  const s = stById(W.listIds[W.idx]); if (!s) return;
  const fields = fieldsFor();
  for (const f of fields) { const c = checkField(entry(s.id, f.subj).comps[f.ci], f.comp.max); if (!c.ok) { toast(c.msg, true); return; } }
  if (W.af < fields.length - 1) { W.af++; return renderCard(); }
  W.idx++; W.af = 0; renderCard();
}
function setStatus(sid, st, advanceAfter) {
  for (const sub of scopeSubjects()) {
    const e = entry(sid, sub);
    e.status = e.status === st ? '' : st;
    if (e.status) e.comps = e.comps.map(() => '');
    touch(sid, sub);
  }
  if (advanceAfter && scopeSubjects().every((sub) => entry(sid, sub).status)) { W.idx++; W.af = 0; }
  renderCard();
}

// ---- table view, with quick type: "17 14.5 ab 19" fills several students at once ----
function quickTypePlan(text, startIdx) {
  const toks = text.trim().split(/[\s,;]+/).filter(Boolean);
  const subs = scopeSubjects(), comps = W.exam.components;
  const per = subs.length * comps.length;
  const plan = []; let i = startIdx, f = 0;
  for (const raw of toks) {
    const tok = raw.toLowerCase();
    if (i >= W.listIds.length) return { plan, error: 'More marks than students left in the list' };
    const sid = W.listIds[i];
    if (tok === 'ab' || tok === 'a' || tok === 'ex' || tok === 'e') {
      if (f !== 0) return { plan, error: '"' + raw + '" must start a new student' };
      plan.push({ sid, status: tok[0] === 'a' ? 'AB' : 'EX' }); i++; continue;
    }
    if (tok === '-' || tok === '_') { f++; if (f >= per) { f = 0; i++; } continue; }
    const sub = subs[Math.floor(f / comps.length)], ci = f % comps.length;
    const chk = checkField(raw, comps[ci].max);
    if (!chk.ok || chk.empty) return { plan, error: 'Roll ' + stById(sid).roll_no + ': ' + (chk.msg || 'not a mark') + ' ("' + raw + '")' };
    plan.push({ sid, sub, ci, val: raw.replace(/\.$/, '') });
    f++; if (f >= per) { f = 0; i++; }
  }
  return { plan, next: i };
}
function applyQuickType(plan) {
  for (const p of plan) {
    if (p.status) { for (const sub of scopeSubjects()) { const e = entry(p.sid, sub); e.status = p.status; e.comps = e.comps.map(() => ''); touch(p.sid, sub); } }
    else { const e = entry(p.sid, p.sub); e.status = ''; e.comps[p.ci] = p.val; touch(p.sid, p.sub); }
  }
}
function quickTypeBar() {
  if (W.locked) return null;
  const firstOpen = () => Math.max(0, W.listIds.findIndex((id) => !studentDone(id)));
  if (W.qtStart == null || W.qtStart >= W.listIds.length) W.qtStart = firstOpen();
  const from = h('select', { 'aria-label': 'Start from roll', onchange: (e) => { W.qtStart = +e.target.value; preview(); } }, W.listIds.map((id, i) => h('option', { value: i, selected: i === W.qtStart }, 'from Roll ' + stById(id).roll_no)));
  const hint = h('span', { class: 'hint' });
  const inp = h('input', { id: 'qt', placeholder: 'Type marks with spaces: 17 14.5 ab 19', autocomplete: 'off', inputmode: 'text', 'aria-label': 'Quick type marks' });
  const preview = () => {
    const r = quickTypePlan(inp.value, W.qtStart);
    if (!inp.value.trim()) { hint.textContent = 'ab = absent · ex = exempt · - = skip'; hint.style.color = ''; return r; }
    const sids = [...new Set(r.plan.map((p) => p.sid))];
    hint.textContent = r.error ? r.error : sids.length ? 'fills Roll ' + stById(sids[0]).roll_no + (sids.length > 1 ? ' to ' + stById(sids[sids.length - 1]).roll_no : '') + ' · Enter' : '';
    hint.style.color = r.error ? 'var(--bad)' : '';
    return r;
  };
  inp.oninput = preview;
  inp.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const r = preview();
    if (r.error || !r.plan.length) return;
    applyQuickType(r.plan);
    W.qtStart = Math.min(r.next, W.listIds.length - 1);
    const n = new Set(r.plan.map((p) => p.sid)).size;
    renderTable(); toast(n + ' student' + (n > 1 ? 's' : '') + ' filled');
    const q = document.getElementById('qt'); if (q) q.focus();
  };
  preview();
  return h('div', { class: 'qt' }, h('span', { class: 'lab' }, 'QUICK TYPE'), inp, from, hint);
}
function renderTable() {
  const body = document.getElementById('body'), pad = document.getElementById('pad'); fill(pad);
  const subs = scopeSubjects(), comps = W.exam.components;
  const head = h('tr', {}, h('th', {}, 'Roll'), h('th', {}, 'Adm.'), h('th', {}, 'Student'),
    subs.flatMap((s) => [...comps.map((c) => h('th', {}, [W.exam.combined ? s : '', W.exam.split ? c.name : (W.exam.combined ? '' : 'Mark')].filter(Boolean).join(' · '), ' /' + c.max)),
      W.exam.split && h('th', { class: 'tot' }, (W.exam.combined ? s + ' · ' : '') + 'Total /' + fmtMark(comps.reduce((a, c) => a + c.max, 0)))]), h('th', {}, W.locked ? '' : 'Status'));
  const rows = W.listIds.map((id) => tableRow(stById(id)));
  fill(body, quickTypeBar(),
    !W.locked && h('div', { class: 'kbd' }, h('span', {}, h('kbd', {}, '↵'), ' or ', h('kbd', {}, '↓'), ' next row'), h('span', {}, h('kbd', {}, '←'), ' ', h('kbd', {}, '→'), ' parts'), h('span', {}, 'type ', h('kbd', {}, 'ab'), ' or ', h('kbd', {}, 'ex'), ' in a cell')),
    h('div', { class: 'tw' }, h('table', { class: 't', id: 'tbl' }, h('thead', {}, head), h('tbody', {}, rows)),
      rows.length === 0 && h('p', { class: 'mute', style: 'padding:16px' }, W.ungraded ? 'Everyone is marked.' : 'No student matches your search.')));
}
function tableRow(s) {
  const subs = scopeSubjects(), comps = W.exam.components;
  const dimmed = subs.every((x) => entry(s.id, x).status);
  const tr = h('tr', { 'data-sid': s.id, class: (dimmed ? 'dim ' : '') + (W.missing.has(s.id) ? 'miss ' : '') + (W.locked ? 'click' : '') });
  const cells = [h('td', {}, h('b', {}, s.roll_no)), h('td', { class: 'mute' }, s.admission_no), h('td', {}, h('b', {}, s.name), subs.some((x) => W.pending.has(keyOf(s.id, x))) && h('span', { class: 'badge s-wait', style: 'margin-left:6px' }, 'Correction requested'))];
  for (const sub of subs) {
  const totCell = W.exam.split && h('td', { class: 'tot' });
  const showTot = () => { if (!totCell) return; const e = entry(s.id, sub), t = partsTotal(e, comps); totCell.className = 'tot' + (t.all && !t.bad ? ' done' : ''); totCell.textContent = e.status ? '' : t.filled ? t.text : '–'; };
  comps.forEach((c, ci) => {
    const e = entry(s.id, sub), chk = checkField(e.comps[ci], c.max);
    const inp = h('input', { class: 'sc-in' + (chk.ok ? '' : ' bad'), value: e.status || e.comps[ci], disabled: W.locked, readOnly: !!e.status, inputmode: 'decimal', 'data-col': subs.indexOf(sub) * comps.length + ci, 'aria-label': s.name + ' ' + sub + ' ' + c.name, autocomplete: 'off',
      oninput: (ev) => {
        const v = ev.target.value.trim();
        if (/^(ab|ex)$/i.test(v)) { setStatusRow(s, v.toUpperCase(), tr); return; }
        e.comps[ci] = v; const k = checkField(v, c.max); ev.target.classList.toggle('bad', !k.ok); ev.target.title = k.msg || ''; touch(s.id, sub); showTot();
      },
      onkeydown: (ev) => { if (e.status && (ev.key === 'Backspace' || ev.key === 'Delete')) { ev.preventDefault(); setStatusRow(s, e.status, tr); return; } tableNav(ev, inp); } });
    cells.push(h('td', {}, inp));
  });
  if (totCell) { showTot(); cells.push(totCell); }
  }
  cells.push(h('td', {}, W.locked ? null : ['AB', 'EX'].map((st) => h('button', { class: 'st' + (subs.every((x) => entry(s.id, x).status === st) ? ' on' : ''), onclick: () => setStatusRow(s, st, tr) }, st))));
  tr.append(...cells);
  if (W.locked) tr.addEventListener('click', () => correctionModal(s));
  return tr;
}
function setStatusRow(s, st, tr) {
  for (const sub of scopeSubjects()) { const e = entry(s.id, sub); e.status = e.status === st ? '' : st; if (e.status) e.comps = e.comps.map(() => ''); touch(s.id, sub); }
  const nr = tableRow(s); tr.replaceWith(nr);
  const next = nr.nextElementSibling; const t = next && next.querySelector('input:not(:disabled)'); if (t) { t.focus(); t.select(); }
}
function tableNav(ev, inp) {
  const tr = inp.closest('tr'); const col = inp.dataset.col;
  const go2 = (row) => { if (!row) return; const t = row.querySelector('input[data-col="' + col + '"]:not(:disabled)') || row.querySelector('input:not(:disabled)'); if (t) { t.focus(); t.select(); } };
  if (ev.key === 'Enter' || ev.key === 'ArrowDown') { ev.preventDefault(); go2(tr.nextElementSibling); }
  else if (ev.key === 'ArrowUp') { ev.preventDefault(); go2(tr.previousElementSibling); }
  else if (ev.key === 'ArrowRight' && inp.selectionStart === inp.value.length) { const n = tr.querySelector('input[data-col="' + (+col + 1) + '"]'); if (n) { ev.preventDefault(); n.focus(); n.select(); } }
  else if (ev.key === 'ArrowLeft' && inp.selectionStart === 0) { const n = tr.querySelector('input[data-col="' + (+col - 1) + '"]'); if (n) { ev.preventDefault(); n.focus(); n.select(); } }
}

// ---- print / save as PDF marksheet ----
// fullDate: a printed sheet is kept, so its dates carry the year
const fullDate = (s) => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };
async function printMarksheet() {
  if (!W) return;
  const prev = document.getElementById('marksheet');
  if (prev) prev.remove();
  document.body.classList.remove('printing-sheet', 'sheet-landscape');

  if (W.dirty && W.dirty.size > 0 && navigator.onLine) {
    try { await saveDraft(true); } catch (_) {}
  }
  const hasUnsaved = W.dirty && W.dirty.size > 0;

  const ex = W.exam;
  let statusText = '';
  let watermarkText = null;
  if (!W.locked) {
    statusText = 'Draft — not yet locked';
    watermarkText = 'DRAFT';
  } else if (!ex.approved_at) {
    statusText = 'Locked — waiting for approval';
    watermarkText = 'NOT APPROVED';
  } else {
    statusText = 'Approved on ' + fullDate(ex.approved_at);
    watermarkText = null;
  }

  const comps = ex.components || [];
  const vis = W.vis || [];
  const isCombined = vis.length > 1;
  const numPerSubj = comps.length + (comps.length >= 2 ? 1 : 0);
  const totalCols = 3 + vis.length * numPerSubj;
  const compSum = comps.reduce((a, c) => a + c.max, 0);
  const compHeader = (c) => (comps.length === 1 && !ex.split ? 'Mark /' + c.max : c.name + ' /' + c.max);

  const subjs = vis.join(' + ');
  const cls = label(ex.class_name, ex.section);
  const headBlock = h('div', { class: 'ms-head' },
    h('div', { class: 'rschool' }, 'GCM Convent School'),
    h('div', { class: 'ms-title' }, 'Marksheet · ' + cls + ' · ' + subjs),
    h('div', { class: 'ms-meta rinfo' },
      h('div', {}, h('small', {}, 'Class'), h('b', {}, cls)),
      h('div', {}, h('small', {}, 'Subject'), h('b', {}, subjs)),
      h('div', {}, h('small', {}, 'Test'), h('b', {}, ex.sub_type + (ex.category ? ' (' + ex.category + ')' : ''))),
      ex.topic ? h('div', {}, h('small', {}, 'Topic'), h('b', {}, ex.topic)) : null,
      h('div', {}, h('small', {}, 'Date'), h('b', {}, ex.date ? fullDate(ex.date) : '—')),
      h('div', {}, h('small', {}, 'Max marks'), h('b', {}, 'Out of ' + ex.max_total)),
      h('div', {}, h('small', {}, 'Teacher'), h('b', {}, ex.owner_name || '—'))
    ),
    h('div', { class: 'ms-status' },
      h('small', {}, 'Status: '),
      h('b', {}, statusText),
      hasUnsaved ? h('span', { class: 'ms-unsaved' }, ' · Includes marks not yet saved') : null
    )
  );

  let thead;
  if (isCombined) {
    const r1 = [
      h('th', { rowspan: 2 }, 'Roll no.'),
      h('th', { rowspan: 2 }, 'Admission no.'),
      h('th', { rowspan: 2 }, 'Name')
    ];
    const r2 = [];
    vis.forEach((s) => {
      r1.push(h('th', { colspan: numPerSubj, class: 'ms-subj-th' }, s));
      comps.forEach((c) => r2.push(h('th', {}, compHeader(c))));
      if (comps.length >= 2) r2.push(h('th', { class: 'ms-tot-th' }, 'Total /' + fmtMark(compSum)));
    });
    thead = h('thead', {}, h('tr', {}, r1), h('tr', {}, r2));
  } else {
    const r1 = [
      h('th', {}, 'Roll no.'),
      h('th', {}, 'Admission no.'),
      h('th', {}, 'Name')
    ];
    comps.forEach((c) => r1.push(h('th', {}, compHeader(c))));
    if (comps.length >= 2) r1.push(h('th', { class: 'ms-tot-th' }, 'Total /' + fmtMark(compSum)));
    thead = h('thead', {}, h('tr', {}, r1));
  }

  const students = W.roster.slice().sort((a, b) => a.roll_sort - b.roll_sort || a.name.localeCompare(b.name));
  const tbody = h('tbody', {}, students.map((s) => {
    const cells = [
      h('td', { class: 'ms-c' }, s.roll_no || '—'),
      h('td', { class: 'ms-c mute' }, s.admission_no || '—'),
      h('td', { class: 'ms-name' }, s.name)
    ];
    for (const sub of vis) {
      const e = entry(s.id, sub);
      if (e.status === 'AB' || e.status === 'EX') {
        comps.forEach(() => cells.push(h('td', { class: 'ms-c ms-st' }, e.status)));
        if (comps.length >= 2) cells.push(h('td', { class: 'ms-c ms-tot ms-st' }, e.status));
      } else {
        comps.forEach((c, ci) => {
          const v = e.comps && e.comps[ci];
          if (v === '' || v == null) cells.push(h('td', { class: 'ms-c ms-miss' }, '—'));
          else { const n = parseFloat(v); cells.push(h('td', { class: 'ms-c' }, isNaN(n) ? v : fmtMark(n))); }
        });
        if (comps.length >= 2) {
          const t = partsTotal(e, comps);
          cells.push(h('td', { class: 'ms-c ms-tot' }, t.filled > 0 ? t.text : '—'));
        }
      }
    }
    return h('tr', {}, cells);
  }));

  const sumHead = h('tr', {},
    isCombined ? h('th', {}, 'Subject') : null,
    h('th', {}, 'Marked'),
    h('th', {}, 'Absent'),
    h('th', {}, 'Exempt'),
    h('th', {}, 'Not marked'),
    h('th', {}, 'Class average'),
    h('th', {}, 'Highest')
  );

  const sumRows = vis.map((sub) => {
    let marked = 0, ab = 0, exm = 0, notMarked = 0;
    const totals = [];
    for (const s of W.roster) {
      const e = entry(s.id, sub);
      if (e.status === 'AB') { ab++; }
      else if (e.status === 'EX') { exm++; }
      else {
        const t = partsTotal(e, comps);
        if (t.all && !t.bad && comps.length > 0) {
          marked++;
          totals.push(t.sum);
        } else {
          notMarked++;
        }
      }
    }
    const avg = totals.length > 0 ? fmtMark(totals.reduce((a, b) => a + b, 0) / totals.length) : '—';
    const highest = totals.length > 0 ? fmtMark(Math.max(...totals)) : '—';
    return h('tr', {},
      isCombined ? h('td', { class: 'ms-sum-subj' }, h('b', {}, sub)) : null,
      h('td', {}, marked),
      h('td', {}, ab),
      h('td', {}, exm),
      h('td', {}, notMarked),
      h('td', {}, avg),
      h('td', {}, highest)
    );
  });

  const summaryBlock = h('div', { class: 'ms-summary' },
    h('div', { class: 'ms-sum-title' }, 'Class summary' + (isCombined ? ' (by subject)' : '')),
    h('table', { class: 'ms-sum-tbl' },
      h('thead', {}, sumHead),
      h('tbody', {}, sumRows)
    )
  );

  const signBlock = h('div', { class: 'rsign ms-sign' },
    h('div', {}, 'Subject teacher'),
    h('div', {}, 'Class teacher'),
    h('div', {}, 'Exam coordinator')
  );

  const now = new Date();
  const printedStr = 'Printed ' + now.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const footBlock = h('div', { class: 'ms-foot' }, printedStr);

  const watermarkEl = watermarkText ? h('div', { class: 'ms-watermark' }, watermarkText) : null;

  const sheet = h('div', { id: 'marksheet', class: 'msheet' + (totalCols > 8 ? ' many-cols' : '') },
    watermarkEl,
    headBlock,
    h('table', { class: 'ms-tbl' }, thead, tbody),
    summaryBlock,
    signBlock,
    footBlock
  );

  document.body.append(sheet);
  document.body.classList.add('printing-sheet');
  if (totalCols > 8) document.body.classList.add('sheet-landscape');

  const cleanup = () => {
    const el = document.getElementById('marksheet');
    if (el) el.remove();
    document.body.classList.remove('printing-sheet', 'sheet-landscape');
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);

  window.print();
}

// ---- save, lock, offline sync ----
function payloadFrom(obj) {
  return Object.entries(obj).map(([k, e]) => { const i = k.indexOf('|'); return { student_id: +k.slice(0, i), subject: k.slice(i + 1), status: e.status, comps: e.comps.map((c) => (c === '' ? null : parseFloat(c))) }; });
}
async function saveDraft(silent) {
  if (W.locked) return true;
  if (!W.dirty.size) { if (!silent) toast('Everything is saved'); return true; }
  for (const k of W.dirty) { const sid = +k.split('|')[0]; const sub = k.slice(k.indexOf('|') + 1); if (entryState(sid, sub) === 'bad') { if (!silent) toast('Fix the red marks before saving', true); return false; } }
  const keys = [...W.dirty], obj = {}; keys.forEach((k) => (obj[k] = W.entries[k]));
  try {
    const r = await api('PUT', '/exams/' + W.id + '/marks', { entries: payloadFrom(obj) });
    keys.forEach((k) => W.dirty.delete(k)); stash(); S.offline = false;
    if (!silent) toast('Saved ' + r.saved + ' mark' + (r.saved === 1 ? '' : 's')); updateProgress(); return true;
  } catch (e) { if (!silent || !e.offline) toast(e.offline ? 'Offline. Marks are safe on this phone and sync when you reconnect.' : e.message, true); return false; }
}
// Unsaved marks are kept on the phone per database and test. Keys written before a database reset
// (or before this rule) carry another or no database id and are never sent: the same test number
// can belong to a different test after a reset.
const stashKey = (id) => 'rea:stash:' + (S.data && S.data.db_id ? S.data.db_id + ':' : '') + id;
// syncStashes pushes marks typed offline on other sheets once the connection is back.
async function syncStashes() {
  if (!navigator.onLine || !S.me) return;
  const pre = stashKey('');
  if (pre === 'rea:stash:') return; // database not known yet: never guess which test a stash belongs to
  let keys = []; try { keys = Object.keys(localStorage).filter((k) => k.startsWith(pre)); } catch (_) {}
  let n = 0;
  for (const k of keys) {
    const id = +k.slice(pre.length); if (!id || (W && W.id === id)) continue;
    let obj; try { obj = JSON.parse(store.get(k) || 'null'); } catch (_) {} if (!obj) continue;
    try { await api('PUT', '/exams/' + id + '/marks', { entries: payloadFrom(obj) }); store.set(k, null); n++; }
    catch (e) { if (e.status === 409 || e.status === 404 || e.status === 403) store.set(k, null); }
  }
  if (n) toast('Synced marks from ' + n + ' sheet' + (n > 1 ? 's' : '') + ' saved offline');
}
window.addEventListener('online', async () => { S.offline = false; const o = document.querySelector('.offline'); if (o) o.remove(); if (W && W.dirty.size) await saveDraft(true); syncStashes(); });
window.addEventListener('offline', () => { S.offline = true; toast('Offline. Keep marking, it saves on this phone.'); });
async function finalize() {
  if (!(await saveDraft(true))) { if (!navigator.onLine) toast('Locking needs a connection. Your marks are safe on this phone.', true); return; }
  const left = W.roster.filter((s) => !W.vis.every((sub) => entryState(s.id, sub) === 'done'));
  if (left.length && !W.exam.combined) return flagMissing(left.map((s) => s.id));
  if (!(await ask('Lock and send to admin?', 'After locking, the admin checks and approves the sheet. Approved marks go into the parents\' weekly report. You can still ask for a correction later.', 'Lock & send'))) return;
  try {
    const r = await api('POST', '/exams/' + W.id + '/finalize', {});
    toast('Sent to admin · ' + r.stats.graded + ' marked, ' + r.stats.absent + ' absent, ' + r.stats.exempt + ' exempt');
    celebrate(r.stats.graded, 'marked and sent to the admin');
    openExam(W.id, { noPush: true });
  } catch (e) {
    if (e.data && e.data.missing) flagMissing([...new Set(e.data.missing.map((m) => m.student_id))]);
    toast(e.message, true);
  }
}
function flagMissing(ids) {
  W.missing = new Set(ids); W.ungraded = true; W.idx = 0;
  if (W.exam.combined && !W.studentWise) W.studentWise = true;
  rebuildList(); W.listIds = ids.slice().sort((a, b) => stById(a).roll_sort - stById(b).roll_sort); viewWorkspace();
  toast(ids.length + ' student' + (ids.length > 1 ? 's' : '') + ' still unmarked, shown below', true);
}

// ---- history & corrections ----
const kindText = {
  created: 'Test created', draft_saved: 'First marks saved', draft_updated: 'Marks updated', locked: 'Locked & sent to admin', discarded: 'Sheet discarded',
  approved: 'Approved by admin', returned: 'Sent back to teacher', split_changed: 'Marks split changed', remark: 'Remark from admin', erp_synced: 'Synced to Frappe', correction_requested: 'Correction requested', correction_approved: 'Correction approved', correction_rejected: 'Correction not approved', correction_synced: 'Correction synced to Frappe' };
function eventDetail(ev) {
  const d = ev.detail || {};
  switch (ev.kind) {
    case 'created': return (d.subjects || []).join(', ') + ' · out of ' + d.max_total + (d.split ? ' (' + d.components.map((c) => c.name + ' ' + c.max).join(' + ') + ')' : '');
    case 'draft_saved': case 'draft_updated': return d.entries_total + ' marks stored';
    case 'approved': return 'Counts in the parents\' weekly report';
    case 'returned': case 'remark': return d.note;
    case 'split_changed': return (d.split ? d.components.map((c) => c.name + ' ' + c.max).join(' + ') : 'one total, out of ' + d.max_total) + (d.marks_kept != null ? ' · ' + d.marks_kept + ' marks kept' + (d.marks_dropped ? ', ' + d.marks_dropped + ' cleared' : '') : d.entries_cleared ? ' · ' + d.entries_cleared + ' entered marks cleared' : '');
    case 'locked': return d.graded + ' marked · ' + d.absent + ' AB · ' + d.exempt + ' EX' + (d.average != null ? ' · average ' + d.average + ' / ' + d.max_total : '');
    case 'correction_requested': return 'Roll ' + d.roll_no + ' ' + d.student + ' (' + d.subject + '): ' + d.old + ' → ' + d.new + ' · ' + d.reason;
    case 'correction_approved': case 'correction_rejected': return 'Roll ' + d.roll_no + ' ' + d.student + ': ' + d.old + ' → ' + d.new + (d.note ? ' · ' + d.note : '');
    case 'correction_synced': return 'Roll ' + d.roll_no + ' ' + d.student + ' · ERP doc ' + d.erp_document;
    case 'erp_synced': return d.message;
    default: return '';
  }
}
function timelineList(events) { return h('div', { class: 'tl' }, events.map((ev) => h('div', { class: 'ev' }, h('b', {}, kindText[ev.kind] || ev.kind), h('div', { class: 'small mute' }, ev.user + ' · ' + fmtTs(ev.ts)), h('div', { class: 'small' }, eventDetail(ev))))); }
async function showTimeline(examId) {
  const id = typeof examId === 'number' ? examId : W.id;
  try {
    const d = await api('GET', '/exams/' + id + '/timeline');
    overlay([h('div', { class: 'row sp' }, h('h2', {}, 'History'), h('button', { class: 'btn sm ghost', onclick: (e) => e.target.closest('.ov').close() }, 'Close')), h('p', { class: 'mute small' }, d.label), timelineList(d.events)]);
  } catch (e) { toast(e.message, true); }
}
// correctionModal: an admin changes a locked score directly; a teacher sends a request to the admin's approval inbox.
function correctionModal(s) {
  const admin = isAdmin();
  const subs = W.vis;
  let subj = subs[0], status = '';
  const body = h('div'), err = h('div', { class: 'err-msg' });
  let vals = [];
  const newTot = h('div', { class: 'mute small', 'aria-live': 'polite' });
  const showNewTot = () => { if (!W.exam.split || status) return fill(newTot); const t = partsTotal({ comps: vals }, W.exam.components); fill(newTot, t.filled ? 'New total: ' + t.text + ' / ' + fmtMark(t.max) + (t.all ? '' : ' (' + t.filled + ' of ' + vals.length + ' parts)') : ''); };
  const reason = h('textarea', { rows: 3, placeholder: admin ? 'Reason (kept in the history)' : 'What happened? e.g. a question was not added', maxLength: 1000 });
  const draw = () => {
    const cur = entry(s.id, subj), comps = W.exam.components;
    vals = comps.map(() => '');
    const inputs = comps.map((c, i) => h('div', {}, h('label', { class: 'f', for: 'cm' + i }, (W.exam.split ? c.name : 'New mark') + ' (out of ' + c.max + ')'),
      h('input', { id: 'cm' + i, inputmode: 'decimal', placeholder: 'out of ' + c.max, value: vals[i], disabled: !!status, oninput: (e) => { vals[i] = e.target.value.trim(); const k = checkField(vals[i], c.max); e.target.classList.toggle('bad', !k.ok); err.textContent = k.msg || ''; showNewTot(); } })));
    fill(body,
      h('p', {}, h('b', {}, 'Roll ' + s.roll_no + ' · ' + s.name)),
      W.pending.has(keyOf(s.id, subj)) && h('div', { class: 'banner wait' }, 'A correction for this student is already waiting for the admin.'),
      subs.length > 1 && h('div', { class: 'pills' }, subs.map((x) => h('button', { class: 'pill sm' + (x === subj ? ' on' : ''), onclick: () => { subj = x; draw(); } }, x))),
      h('label', { class: 'f' }, 'Current mark'), h('div', { class: 'cur-mark' }, h('b', {}, cur.status || cur.comps.join(' + ') + (cur.comps.length > 1 ? ' = ' + fmtMark(cur.comps.reduce((a, b) => a + parseFloat(b || 0), 0)) : ''))),
      h('label', { class: 'f' }, 'Change to'), h('div', { class: 'pills', style: 'margin-top:0' }, [['', 'Mark'], ['AB', 'Absent'], ['EX', 'Exempt']].map(([v, l]) => h('button', { class: 'pill sm' + (status === v ? ' on' : ''), onclick: () => { status = v; draw(); } }, l))),
      inputs, newTot, err, h('label', { class: 'f' }, 'Reason'), reason);
    showNewTot();
  };
  draw();
  const ov = overlay([h('h2', {}, admin ? 'Change a score' : 'Ask for a correction'), !admin && h('p', { class: 'mute small' }, 'The admin approves it before the mark changes.'), body,
    h('div', { class: 'row', style: 'margin-top:14px' }, h('button', { class: 'btn grow', onclick: async () => {
      const comps = vals.map((v) => (v === '' ? null : parseFloat(v)));
      for (let i = 0; i < comps.length && !status; i++) { const k = checkField(vals[i], W.exam.components[i].max); if (!k.ok) return (err.textContent = k.msg); if (k.empty) return (err.textContent = 'Enter the new mark'); }
      try {
        const r = await api('POST', '/exams/' + W.id + '/corrections', { student_id: s.id, subject: subj, status, comps: status ? [] : comps, reason: reason.value });
        ov.close(); toast(r.state === 'pending' ? 'Correction request sent to the admin' : 'Score updated'); openExam(W.id, { noPush: true });
      } catch (e) { err.textContent = e.message; }
    } }, admin ? 'Save change' : 'Send to admin'), h('button', { class: 'btn ghost', onclick: () => ov.close() }, 'Cancel'))]);
}

// ---------- admin space ----------
async function runMasterSync(btn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = 'Syncing…';
  try { const r = await api('POST', '/admin/sync/master', {}); toast('Roster synced in ' + r.duration_ms + ' ms'); render(); }
  catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = old; }
}
async function pgAdminDashboard() {
  const o = S.counts, c = o.counts, p = o.parents || {};
  const waiting = c.pending_approvals + c.pending_corrections;
  const [appr, corr, drafts] = await Promise.all([api('GET', '/admin/approvals?state=pending'), api('GET', '/admin/corrections?state=pending'), api('GET', '/admin/exams?status=draft')]);
  const overdue = drafts.exams.filter((r) => Date.now() - new Date(r.exam.created_at) > 3 * 864e5);
  const readPct = p.students ? Math.round(p.seen / p.students * 100) + '%' : '–';
  const nudgeAll = async () => {
    if (!(await ask('Remind ' + overdue.length + ' teacher' + (overdue.length > 1 ? 's' : '') + '?', 'Each teacher with a sheet open for more than 3 days gets a reminder on their Today screen.', 'Send reminders'))) return;
    let n = 0; for (const r of overdue) { try { await api('POST', '/admin/exams/' + r.exam.id + '/nudge', { note: '' }); n++; } catch (_) {} }
    toast(n + ' reminder' + (n === 1 ? '' : 's') + ' sent');
  };
  const syncBtn = h('button', { class: 'btn ghost', onclick: (e) => runMasterSync(e.target) }, 'Sync roster now');
  shellMount({
    title: 'Pulse', sub: dateSub() + ' · ' + greet(),
    cta: h('button', { class: 'cta', onclick: () => go('a/approvals') }, icon('inbox'), h('span', { class: 'lbl' }, 'Approvals' + (waiting ? ' (' + waiting + ')' : ''))),
    content: [
      storageBanner(),
      h('div', { class: 'pulse' },
        h('button', { class: 'tile t-ink lead', style: 'text-align:left', onclick: () => go('a/approvals') }, waiting ? shape('bolt', 120, 'var(--lav)', 'right:-14px;top:-22px') : shape('burst', 130, 'var(--olive)', 'right:-24px;top:-34px'),
          h('div', { class: 'eyebrow', style: 'position:relative;opacity:.7' }, 'Waiting on you'), h('div', { class: 'disp', style: 'position:relative' }, waiting ? waiting + (waiting === 1 ? ' sheet' : ' items') : 'All clear'),
          h('div', { class: 'small', style: 'position:relative;margin-top:8px;opacity:.8' }, c.pending_approvals + ' to approve · ' + c.pending_corrections + ' correction' + (c.pending_corrections === 1 ? '' : 's'))),
        statCard('', c.approved_week, 'Approved this week', c.locked + ' locked in total', 't-olive'),
        h('div', { class: 'stat' + (overdue.length ? ' t-pink' : '') }, h('div', { class: 'l' }, 'Drafts over 3 days'), h('b', {}, overdue.length), overdue.length ? h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: nudgeAll }, 'Remind teachers') : h('div', { class: 'd' }, 'Nobody is behind')),
        statCard('', readPct, 'Parents read', p.week ? p.seen + ' of ' + p.students + ' · week of ' + fmtDate(p.week) : 'No weekly report sent yet', 't-sky')),
      h('div', { class: 'cols' },
        h('div', {}, h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', {}, 'Waiting on you'), h('button', { class: 'btn sm', onclick: () => go('a/approvals') }, 'Open inbox')),
          waiting === 0 ? emptyState('check', 'All clear. New sheets from teachers land here.') : [
            appr.exams.slice(0, 5).map((r) => h('div', { class: 'li' }, h('div', { class: 'grow' }, testName(r.exam, r.exam.owner_name + ' · sent ' + ago(r.exam.locked_at))), r.warnings ? h('span', { class: 'badge s-attn' }, r.warnings + ' to check') : null, h('button', { class: 'btn sm ghost', onclick: () => { S.ibSel = { t: 'exam', id: r.exam.id }; go('a/approvals'); } }, 'Review'))),
            corr.corrections.slice(0, 3).map((x) => h('div', { class: 'li' }, h('div', { class: 'grow' }, h('b', {}, 'Correction · Roll ' + x.roll_no + ' ' + x.student), h('div', { class: 'small mute' }, x.old + ' → ' + x.new + ' · ' + x.subject + ' · ' + x.requested_by)), h('button', { class: 'btn sm ghost', onclick: () => { S.ibSel = { t: 'corr', id: x.id }; go('a/approvals'); } }, 'Review')))]),
          h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', {}, 'Recent activity'), h('button', { class: 'btn sm ghost', onclick: () => go('a/marks') }, 'All tests')),
            S.data.recent.length === 0 ? emptyState('list', 'No tests yet. They appear here as teachers start them.') : S.data.recent.map((e) => examItem(e, h('button', { class: 'btn sm ghost', onclick: () => openExam(e.id) }, 'Open'))))),
        h('div', {},
          overdue.length > 0 && h('div', { class: 'card' }, h('h3', {}, 'Drafts older than 3 days'), overdue.slice(0, 6).map((r) => h('div', { class: 'li' }, h('div', { class: 'grow' }, testName(r.exam, r.exam.owner_name + ' · ' + r.graded + ' / ' + r.total + ' marked')),
            h('button', { class: 'btn sm ghost', onclick: async () => { try { await api('POST', '/admin/exams/' + r.exam.id + '/nudge', { note: '' }); toast('Reminder sent to ' + r.exam.owner_name); } catch (e) { toast(e.message, true); } } }, 'Remind')))),
          h('div', { class: 'card' }, h('h3', {}, 'School'), h('div', { class: 'grid2' }, h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Students'), h('b', {}, c.students)), h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Teachers'), h('b', {}, c.teachers)), h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Open sheets'), h('b', {}, c.drafts)), h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Sync queue'), h('b', {}, c.pending_jobs)))),
          h('div', { class: 'card' }, h('h3', {}, 'Frappe'), !o.frappe_configured && h('div', { class: 'banner bad' }, 'Frappe is not configured. Marks stay safe here and sync once it is.'),
            h('p', { class: 'mute', style: 'margin:0 0 10px' }, 'Roster pulls every 7 days. Last sync: ', h('b', {}, o.last_master_sync ? fmtTs(o.last_master_sync) : 'never')), syncBtn))),
    ],
  });
}
let ibKeys = null;
// pgAdminApprovals is one inbox for submitted sheets and teachers' correction requests, with the checks next to them.
async function pgAdminApprovals() {
  const [d, cr] = await Promise.all([api('GET', '/admin/approvals'), api('GET', '/admin/corrections?state=pending')]);
  const pend = d.exams.filter((r) => !r.approved), done = d.exams.filter((r) => r.approved).slice(0, 12);
  const items = [...pend.map((r) => ({ t: 'exam', id: r.exam.id, r })), ...cr.corrections.map((c) => ({ t: 'corr', id: c.id, c }))];
  const all = [...items, ...done.map((r) => ({ t: 'exam', id: r.exam.id, r }))];
  if (!S.ibSel || !all.some((x) => x.t === S.ibSel.t && x.id === S.ibSel.id)) S.ibSel = items[0] ? { t: items[0].t, id: items[0].id } : null;
  const list = h('div', { class: 'card ib-list', style: 'padding:10px' });
  const detail = h('div', { class: 'card', id: 'ibd', style: 'padding:0;overflow:hidden' });
  const approve = async (id) => { try { await api('POST', '/admin/exams/' + id + '/approve', {}); toast('Approved. Parents see it in the weekly report.'); celebrate('Approved', 'In the parents\' weekly report'); render(); } catch (e) { toast(e.message, true); } };
  const itemBtn = (x) => {
    const on = S.ibSel && x.t === S.ibSel.t && x.id === S.ibSel.id;
    if (x.t === 'exam') {
      const e = x.r.exam;
      return h('button', { class: 'ib-item' + (on ? ' on' : ''), onclick: () => { S.ibSel = { t: 'exam', id: e.id }; drawList(); drawDetail(); if (innerWidth < 1000) document.getElementById('ibd').scrollIntoView({ behavior: 'smooth' }); } },
        h('span', { class: 'ib-sw' }, shortCls(e.class_name, e.section)),
        h('span', { class: 'grow' }, h('span', { class: 'tt' }, e.sub_type + ' · ' + subjOf(e)), h('span', { class: 'ss' }, e.owner_name + ' · ' + (x.r.approved ? 'approved ' + ago(e.approved_at) : 'locked ' + ago(e.locked_at)))),
        x.r.approved ? h('span', { class: 'badge s-done' }, 'Approved') : x.r.warnings ? h('span', { class: 'badge s-attn' }, x.r.warnings + ' to check') : h('span', { class: 'badge s-prog' }, 'Review'));
    }
    const c = x.c;
    return h('button', { class: 'ib-item' + (on ? ' on' : ''), onclick: () => { S.ibSel = { t: 'corr', id: c.id }; drawList(); drawDetail(); if (innerWidth < 1000) document.getElementById('ibd').scrollIntoView({ behavior: 'smooth' }); } },
      h('span', { class: 'ib-sw corr' }, '±'),
      h('span', { class: 'grow' }, h('span', { class: 'tt' }, 'Roll ' + c.roll_no + ' · ' + c.student), h('span', { class: 'ss' }, c.subject + ' · ' + c.old + ' → ' + c.new + ' · ' + c.requested_by)), h('span', { class: 'badge s-info' }, 'Correction'));
  };
  const drawList = () => fill(list,
    h('div', { class: 'row sp', style: 'padding:4px 6px 6px' }, h('h3', { style: 'margin:0' }, 'Inbox'), h('span', { class: 'small mute' }, h('kbd', {}, 'J'), ' ', h('kbd', {}, 'K'), ' move · ', h('kbd', {}, 'A'), ' approve')),
    items.length ? items.map(itemBtn) : emptyState('check', 'All clear. New sheets and correction requests from teachers appear here.'),
    done.length > 0 && [h('div', { class: 'eyebrow mute', style: 'padding:12px 8px 4px' }, 'Recently approved'), done.map((r) => itemBtn({ t: 'exam', id: r.exam.id, r }))]);
  const drawDetail = async () => {
    const sel = S.ibSel;
    if (!sel) return fill(detail, h('div', { style: 'padding:22px' }, emptyState('inbox', items.length ? 'Pick an item to review it.' : 'Nothing to review. Approved sheets go straight into the parents\' weekly report.')));
    if (sel.t === 'corr') {
      const c = cr.corrections.find((x) => x.id === sel.id);
      const decide = async (action) => {
        const note = action === 'reject' ? await askNote('Not approve this correction?', 'The teacher sees your note.', 'Do not approve', true, 'Why not?') : '';
        if (note == null) return;
        try { await api('POST', '/admin/corrections/' + c.id + '/' + action, { note }); toast(action === 'approve' ? 'Correction approved' : 'Correction not approved'); S.ibSel = null; render(); } catch (e) { toast(e.message, true); }
      };
      return fill(detail, h('div', { style: 'padding:22px' },
        h('div', { class: 'eyebrow mute' }, 'Correction request · ' + c.label), h('div', { class: 'disp', style: 'font-size:2.4rem;margin-top:6px' }, 'Roll ' + c.roll_no + ' · ' + c.student),
        h('div', { class: 'row', style: 'margin:18px 0;gap:16px' }, h('div', { class: 'mstat', style: 'flex:1' }, h('div', { class: 'eyebrow' }, 'Now'), h('b', {}, c.old)), h('span', { class: 'disp', style: 'font-size:2rem' }, '→'), h('div', { class: 'mstat t-olive', style: 'flex:1' }, h('div', { class: 'eyebrow' }, 'Asked for'), h('b', {}, c.new))),
        h('div', { class: 'banner' }, h('b', {}, c.requested_by + ': '), c.reason), h('div', { class: 'small mute' }, c.subject + ' · requested ' + fmtTs(c.requested_at)),
        h('div', { class: 'row', style: 'margin-top:16px' }, h('button', { class: 'btn', onclick: () => decide('approve') }, icon('check'), 'Approve change'), h('button', { class: 'btn ghost', onclick: () => decide('reject') }, 'Do not approve'), h('button', { class: 'btn ghost', onclick: () => openExam(c.exam_id) }, 'Open sheet'))));
    }
    fill(detail, h('div', { style: 'padding:40px', class: 'mute' }, 'Loading…'));
    const [rv, tl] = await Promise.all([api('GET', '/admin/exams/' + sel.id + '/review'), api('GET', '/exams/' + sel.id + '/timeline')]);
    if (!S.ibSel || S.ibSel.id !== sel.id) return;
    const e = rv.exam, max = Math.max(1, ...rv.bins.map((b) => b.n));
    const delta = rv.prev_avg_pct != null ? Math.round((rv.avg_pct - rv.prev_avg_pct) * 10) / 10 : null;
    fill(detail,
      h('div', { class: 'row', style: 'padding:20px 22px 16px;border-bottom:1px solid var(--line);align-items:flex-start' },
        h('div', { class: 'grow' }, h('div', { class: 'eyebrow mute' }, shortCls(e.class_name, e.section) + ' · ' + subjOf(e) + ' · ' + e.owner_name + ' · out of ' + e.max_total), h('div', { class: 'disp', style: 'font-size:2.6rem;margin-top:6px' }, e.sub_type + (e.topic ? ' · ' + e.topic : '')), h('div', { class: 'small mute', style: 'margin-top:4px' }, fmtDate(e.date))),
        e.approved_at ? h('span', { class: 'badge s-done', style: 'font-size:.85rem;padding:8px 14px' }, 'Approved ' + ago(e.approved_at)) : h('button', { class: 'btn', id: 'approve', onclick: () => approve(e.id) }, 'Approve', icon('check'))),
      h('div', { class: 'cols', style: 'gap:0' },
        h('div', { style: 'padding:18px 22px;border-right:1px solid var(--line)' },
          h('div', { class: 'grid2', style: 'grid-template-columns:repeat(3,minmax(0,1fr))' },
            h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Average'), h('b', {}, rv.avg_pct + '%')),
            h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Absent'), h('b', {}, rv.absent + (rv.exempt ? ' +' + rv.exempt + ' EX' : ''))),
            h('div', { class: 'mstat' }, h('div', { class: 'eyebrow' }, 'Vs last'), h('b', {}, delta == null ? '–' : (delta > 0 ? '▲ ' : delta < 0 ? '▼ ' : '') + Math.abs(delta)))),
          h('div', { class: 'eyebrow', style: 'margin:18px 0 10px' }, 'Spread'),
          h('div', { class: 'dist' }, rv.bins.map((b) => h('div', {}, h('span', { class: 'small', style: 'font-weight:800' }, b.n), h('div', { class: 'bar' + (b.n === max ? ' top' : ''), style: 'height:' + Math.max(4, Math.round(b.n / max * 110)) + 'px' }), h('span', { class: 'small mute', style: 'font-size:.7rem;white-space:nowrap' }, b.label)))),
          h('div', { class: 'eyebrow', style: 'margin:18px 0 8px' }, 'Checks'),
          rv.flags.length ? rv.flags.map((f) => h('div', { class: 'flag ' + f.level }, icon(f.level === 'warn' ? 'alert' : 'check'), f.text)) : h('div', { class: 'flag good' }, icon('check'), 'Nothing unusual in this sheet.')),
        h('div', { style: 'padding:18px 22px' }, h('div', { class: 'eyebrow', style: 'margin-bottom:12px' }, 'History'), timelineList(tl.events),
          h('div', { class: 'row', style: 'margin-top:8px' },
            h('button', { class: 'btn sm quiet', onclick: () => openExam(e.id) }, 'Open sheet'),
            !e.approved_at && h('button', { class: 'btn sm ghost', onclick: async () => { const n = await askNote('Send back to ' + e.owner_name + '?', 'The sheet opens again for the teacher, with your note.', 'Send back', true, 'What should the teacher fix?'); if (n == null) return; try { await api('POST', '/admin/exams/' + e.id + '/return', { note: n }); toast('Sent back to ' + e.owner_name); S.ibSel = null; render(); } catch (x) { toast(x.message, true); } } }, 'Send back'),
            h('button', { class: 'btn sm quiet', onclick: async () => { const n = await askNote('Remark for ' + e.owner_name, 'Shows on the teacher\'s Today screen.', 'Send remark', true); if (n == null) return; try { await api('POST', '/admin/exams/' + e.id + '/remark', { note: n }); toast('Remark sent'); drawDetail(); } catch (x) { toast(x.message, true); } } }, 'Remark')))));
  };
  const keys = (ev) => {
    if (!document.getElementById('ibd')) { document.removeEventListener('keydown', keys); ibKeys = null; return; }
    if (document.querySelector('.ov') || /INPUT|TEXTAREA|SELECT/.test((ev.target || {}).tagName || '')) return;
    const i = items.findIndex((x) => S.ibSel && x.t === S.ibSel.t && x.id === S.ibSel.id);
    if (ev.key === 'j' || ev.key === 'k') { const n = items[Math.max(0, Math.min(items.length - 1, i + (ev.key === 'j' ? 1 : -1)))]; if (n) { S.ibSel = { t: n.t, id: n.id }; drawList(); drawDetail(); } }
    else if (ev.key === 'a' && S.ibSel && S.ibSel.t === 'exam') { const b = document.getElementById('approve'); if (b) b.click(); }
  };
  if (ibKeys) document.removeEventListener('keydown', ibKeys);
  ibKeys = keys; document.addEventListener('keydown', keys);
  shellMount({ title: 'Approvals', sub: pend.length + ' sheet' + (pend.length === 1 ? '' : 's') + ' and ' + cr.corrections.length + ' correction' + (cr.corrections.length === 1 ? '' : 's') + ' waiting',
    cta: pend.length > 1 ? h('button', { class: 'cta', onclick: async () => {
      const flagged = pend.filter((r) => r.warnings).length;
      if (!(await ask('Approve all ' + pend.length + ' sheets?', flagged ? flagged + ' of them have checks you have not looked at.' : 'None of them has a warning.', 'Approve all'))) return;
      let n = 0; for (const r of pend) { try { await api('POST', '/admin/exams/' + r.exam.id + '/approve', {}); n++; } catch (_) {} } toast('Approved'); celebrate(n, 'sheets approved'); render(); } }, 'Approve all (' + pend.length + ')') : null,
    content: h('div', { class: 'inbox' }, list, detail) });
  drawList(); drawDetail();
}
async function pgAdminMarks() {
  const q0 = S.q; S.q = '';
  const [scope, users] = await Promise.all([api('GET', '/scope'), api('GET', '/admin/users')]);
  const classes = [...new Set(scope.groups.map((g) => g.class_name))];
  const fc = h('select', { 'aria-label': 'Class' }, h('option', { value: '' }, 'All classes'), classes.map((c) => h('option', { value: c }, c)));
  const fs = h('select', { 'aria-label': 'Section' }, h('option', { value: '' }, 'All sections'));
  const ft = h('select', { 'aria-label': 'Teacher' }, h('option', { value: '' }, 'All teachers'), users.users.filter((u) => u.role === 'teacher').map((u) => h('option', { value: u.id }, u.name)));
  const fst = h('select', { 'aria-label': 'Status' }, [['', 'All statuses'], ['draft', 'Draft'], ['locked', 'Sent']].map(([v, l]) => h('option', { value: v }, l)));
  const out = h('div');
  const load = async () => {
    const d = await api('GET', '/admin/exams?class_name=' + encodeURIComponent(fc.value) + '&section=' + encodeURIComponent(fs.value) + '&owner=' + ft.value + '&status=' + fst.value);
    const q = q0.toLowerCase();
    const rows = d.exams.filter((r) => !q || (r.exam.label + ' ' + r.exam.owner_name).toLowerCase().includes(q));
    fill(out, rows.length === 0 ? emptyState('search', 'No tests match these filters.') : h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Test', 'Teacher', 'Marked', 'Status', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, testName(r.exam)), h('td', {}, r.exam.owner_name), h('td', { class: 'num' }, r.graded + ' / ' + r.total), h('td', {}, stBadge(r.exam, r.exam.status === 'draft' ? null : r.sync)),
        h('td', {}, h('div', { class: 'row', style: 'flex-wrap:nowrap;justify-content:flex-end' }, h('button', { class: 'btn sm quiet', onclick: () => showTimeline(r.exam.id) }, 'History'), h('button', { class: 'btn sm ghost', onclick: () => openExam(r.exam.id) }, 'Open')))))))));
  };
  fc.onchange = () => { fill(fs, h('option', { value: '' }, 'All sections'), scope.groups.filter((g) => g.class_name === fc.value && g.section).map((g) => h('option', { value: g.section }, 'Section ' + g.section))); load(); };
  fs.onchange = ft.onchange = fst.onchange = load;
  shellMount({ title: 'Marks explorer', sub: 'Every marking sheet in the school', content: [h('div', { class: 'filters' }, fc, fs, ft, fst), h('div', { class: 'card' }, out)] });
  await load();
}
const CF = { state: '', q: '' };
async function pgAdminCorrections() {
  const d = await api('GET', '/admin/corrections');
  const list = h('div');
  const chips = h('div', { class: 'row' });
  const q = h('input', { type: 'search', placeholder: 'Search student, roll, test, subject, reason', value: CF.q });
  const bar = h('div', { class: 'row', style: 'margin-bottom:14px;gap:10px;flex-wrap:wrap' }, chips, h('div', { class: 'grow' }, q));
  const stateLbl = (c) => c.state === 'pending' ? h('span', { class: 'badge s-wait' }, 'With admin') : c.state === 'rejected' ? h('span', { class: 'badge s-attn' }, 'Not approved') : h('span', { class: 'badge s-done' }, c.decision_note === 'Edited directly by administrator' ? 'Edited by admin' : 'Approved');
  const draw = () => {
    const t = CF.q.trim().toLowerCase();
    const rows = d.corrections.filter((c) => (!CF.state || c.state === CF.state) && (!t || [c.student, c.roll_no, c.admission_no, c.label, c.subject, c.reason, c.requested_by].join(' ').toLowerCase().includes(t)));
    fill(chips, [['', 'All (' + d.corrections.length + ')'], ['pending', 'With admin'], ['approved', 'Approved'], ['rejected', 'Not approved']].map(([v, l]) => h('button', { class: 'pill sm' + (CF.state === v ? ' on' : ''), onclick: () => { CF.state = v; draw(); } }, l)));
    fill(list, rows.length === 0 ? h('div', { class: 'card' }, emptyState('clock', CF.q || CF.state ? 'No corrections match.' : 'No corrections yet. Changes to locked marks are logged here.')) : h('div', { class: 'card' }, h('div', { class: 'tscroll' }, h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, ['When', 'Student', 'Test · Subject', 'Change', 'Reason', 'By', 'Status', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows.map((c) => h('tr', {}, h('td', {}, fmtTs(c.decided_at || c.requested_at)), h('td', {}, h('b', {}, c.student), h('div', { class: 'small mute' }, 'Roll ' + c.roll_no + ' · Adm. ' + c.admission_no)),
        h('td', {}, c.label, h('div', { class: 'small mute' }, c.subject)), h('td', {}, h('b', {}, c.old + ' → ' + c.new)), h('td', {}, c.reason),
        h('td', {}, c.decided_by || c.requested_by), h('td', {}, stateLbl(c)),
        h('td', {}, c.state === 'pending' ? h('button', { class: 'btn sm', onclick: () => { S.ibSel = { t: 'corr', id: c.id }; go('a/approvals'); } }, 'Review') : h('button', { class: 'btn sm quiet', onclick: () => showTimeline(c.exam_id) }, 'History')))))))));
  };
  q.oninput = () => { CF.q = q.value; clearTimeout(q.t); q.t = setTimeout(draw, 150); };
  shellMount({ title: 'Corrections log', sub: 'Every change to a locked sheet: who, when and why', content: [h('div', { class: 'banner' }, 'Teachers ask for corrections from a locked sheet. The requests wait in Approvals. Admins can also change a score directly from the sheet; each change is kept here.'), bar, list] });
  draw();
}
const A = { class_name: null, section: null }; // allocation page selection
async function pgAdminClasses() {
  const d = await api('GET', '/admin/classes');
  shellMount({ title: 'Classes', sub: 'Rosters pulled from Frappe student groups', content: h('div', { class: 'card' }, d.classes.length === 0 ? emptyState('school', 'No classes yet. Pull the roster from Frappe to fill them in.', h('button', { class: 'btn sm', onclick: (e) => runMasterSync(e.target) }, 'Sync roster now')) :
    h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Class', 'Section', 'Students', 'Subjects staffed', 'Teachers', 'Open', 'Locked', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.classes.map((g) => h('tr', {}, h('td', {}, h('b', {}, g.class_name)), h('td', {}, g.section || '—'), h('td', {}, g.students), h('td', {}, g.subjects), h('td', {}, g.teachers), h('td', {}, g.drafts), h('td', {}, g.locked),
        h('td', {}, h('button', { class: 'btn sm ghost', onclick: () => { A.class_name = g.class_name; A.section = g.section; go('a/allocations'); } }, 'Assign teachers'), ' ', h('button', { class: 'btn sm ghost', onclick: () => { INS.tab = 'classes'; go('a/insights'); } }, 'Insights')))))))) });
}
async function pgAdminAllocations() {
  const scope = await api('GET', '/scope');
  const classes = [...new Set(scope.groups.map((g) => g.class_name))];
  const body = h('div');
  const draw = async () => {
    const secs = scope.groups.filter((g) => g.class_name === A.class_name);
    const parts = [h('label', { class: 'f' }, '1 · Class'), h('div', { class: 'pills' }, classes.map((c) => h('button', { class: 'pill sm' + (A.class_name === c ? ' on' : ''), onclick: () => { A.class_name = c; const s = scope.groups.filter((g) => g.class_name === c); A.section = s.length === 1 ? s[0].section : null; draw(); } }, c)))];
    if (A.class_name) parts.push(h('label', { class: 'f' }, '2 · Section'), h('div', { class: 'pills' }, secs.map((g) => h('button', { class: 'pill sm' + (A.section === g.section ? ' on' : ''), onclick: () => { A.section = g.section; draw(); } }, g.section || 'Whole class'))));
    const matrix = h('div');
    if (A.class_name && A.section !== null) {
      parts.push(h('label', { class: 'f' }, '3 · Teacher per subject'), matrix);
      fill(body, parts);
      const m = await api('GET', '/admin/allocations?class_name=' + encodeURIComponent(A.class_name) + '&section=' + encodeURIComponent(A.section));
      const assign = async (subject, user_id, assigned) => { try { await api('PUT', '/admin/allocations/assign', { class_name: A.class_name, section: A.section, subject, user_id, assigned }); draw(); } catch (e) { toast(e.message, true); } };
      fill(matrix, h('div', { class: 'small mute', style: 'margin-bottom:8px' }, label(A.class_name, A.section) + ' · ' + m.students + ' students'), h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Subject', 'Assigned teachers', 'Add teacher'].map((x) => h('th', {}, x)))),
        h('tbody', {}, m.subjects.map((s) => {
          const free = m.teachers.filter((t) => !s.teachers.some((x) => x.id === t.id));
          const sel = h('select', { 'aria-label': 'Add teacher for ' + s.subject, style: 'min-width:220px' }, h('option', { value: '' }, free.length ? 'Select teacher…' : (m.teachers.length ? 'All teachers already assigned' : 'No teachers yet: add them in Teachers')), free.map((t) => h('option', { value: t.id }, t.name)));
          return h('tr', {}, h('td', {}, h('b', {}, s.subject)),
            h('td', {}, s.teachers.length === 0 ? h('span', { class: 'mute' }, 'Unassigned') : h('div', { class: 'chips' }, s.teachers.map((t) => h('span', { class: 'chip on' }, t.name, h('button', { class: 'x', 'aria-label': 'Remove ' + t.name, onclick: () => assign(s.subject, t.id, false) }, '✕'))))),
            h('td', {}, h('div', { class: 'row', style: 'flex-wrap:nowrap' }, sel, h('button', { class: 'btn sm', onclick: () => sel.value ? assign(s.subject, +sel.value, true) : toast('Select a teacher first', true) }, 'Assign'))));
        })))));
    } else fill(body, parts);
  };
  shellMount({ title: 'Teacher allocation', sub: 'Class, then section, then a teacher for every subject', content: h('div', { class: 'card' }, body) });
  await draw();
}
async function pgAdminTeachers() {
  const [d, scope] = await Promise.all([api('GET', '/admin/users'), api('GET', '/scope')]);
  const name = h('input', { placeholder: 'Full name' }), mob = h('input', { placeholder: 'Mobile (10 digits)', inputmode: 'numeric' }), em = h('input', { placeholder: 'Email', type: 'email' });
  const role = h('select', {}, h('option', { value: 'teacher' }, 'Teacher'), h('option', { value: 'admin' }, 'Administrator / exam coordinator'));
  const prof = profileFields({});
  const err = h('div', { class: 'err-msg' });
  shellMount({ title: 'Teachers', sub: 'Add teachers and choose what they can see', content: [
    h('div', { class: 'card' }, h('h3', {}, 'Add a teacher'), h('div', { class: 'grid2' }, name, mob, em, role), prof.el, err,
      h('button', { class: 'btn', style: 'margin-top:10px', onclick: async () => { try { await api('POST', '/admin/users', { name: name.value, mobile: mob.value, email: em.value, role: role.value, ...prof.value() }); toast('User added'); render(); } catch (e) { err.textContent = e.message; } } }, 'Add')),
    importCard(), sisTeachersCard(d.users),
    d.users.map((u) => {
      const holder = h('div');
      return h('div', { class: 'card', 'data-uid': u.id }, h('div', { class: 'row sp' }, h('div', {}, h('b', {}, u.name), ' ', h('span', { class: 'badge' }, u.role), !u.active && h('span', { class: 'badge s-attn' }, 'inactive'), ' ', sisChip(u), h('div', { class: 'small mute' }, [u.mobile, u.email].filter(Boolean).join(' · ') + ' · ' + u.allocations + ' allocations')),
        h('div', { class: 'row' }, u.role === 'teacher' && u.sis_state === 'none' && u.active && h('button', { class: 'btn sm', onclick: (e) => addToSIS(e.target, '/admin/users/' + u.id + '/sis') }, 'Add to SIS'),
          u.role === 'teacher' && h('button', { class: 'btn sm ghost', onclick: () => detailsEditor(holder, u) }, 'Details'),
          u.role === 'teacher' && h('button', { class: 'btn sm ghost', onclick: () => allocEditor(holder, u, scope) }, 'Classes & subjects'),
          h('button', { class: 'btn sm ghost', onclick: async () => { try { await api('PUT', '/admin/users/' + u.id, { ...u, active: !u.active }); render(); } catch (e) { toast(e.message, true); } } }, u.active ? 'Deactivate' : 'Activate'))), holder);
    })] });
}
// Gender and dates: optional here, but the SIS needs gender and date of birth to make a new Employee.
function profileFields(u) {
  const gender = h('select', {}, h('option', { value: '' }, 'Not set'), ['Female', 'Male', 'Other'].map((g) => h('option', { value: g, selected: u.gender === g }, g)));
  const dob = h('input', { type: 'date', value: u.dob || '' }), doj = h('input', { type: 'date', value: u.doj || '' });
  const lab = (t, el) => h('label', { class: 'small mute', style: 'display:grid;gap:4px' }, t, el);
  return {
    el: h('div', {}, h('div', { class: 'grid2', style: 'margin-top:10px' }, lab('Gender (optional)', gender), lab('Date of birth (optional)', dob), lab('Date of joining (optional)', doj)),
      h('div', { class: 'small mute', style: 'margin-top:6px' }, 'Needed only if this teacher has no Employee in the SIS yet: with gender and date of birth, one is made for them in the Teaching department.')),
    value: () => ({ gender: gender.value, dob: dob.value, doj: doj.value }),
  };
}
function detailsEditor(holder, u) {
  const prof = profileFields(u);
  holder.replaceChildren(h('div', { class: 'card', style: 'margin-top:10px' }, prof.el,
    h('button', { class: 'btn sm', style: 'margin-top:10px', onclick: async () => { try { await api('PUT', '/admin/users/' + u.id, { ...u, ...prof.value() }); toast('Details saved'); render(); } catch (e) { toast(e.message, true); } } }, 'Save details')));
}
// Teachers are SIS Instructors: the chip says whether this one is linked, on its way, or not there yet.
function sisChip(u) {
  if (u.role !== 'teacher') return null;
  if (u.sis_state === 'linked') return h('span', { class: 'badge s-done', title: 'SIS Instructor ' + u.sis_instructor }, 'In the SIS');
  if (u.sis_state === 'sending') return h('span', { class: 'badge s-wait' }, 'Sending to the SIS');
  if (u.sis_state === 'error') return h('span', { class: 'badge s-attn', title: u.sis_error }, 'SIS retrying');
  return h('span', { class: 'badge s-info' }, 'Not in the SIS');
}
async function addToSIS(btn, path) {
  btn.disabled = true;
  try { const r = await api('POST', path); toast(r.queued === 1 ? 'Sending to the SIS' : 'Sending ' + r.queued + ' teachers to the SIS'); setTimeout(render, 2500); }
  catch (x) { toast(x.message, true); btn.disabled = false; }
}
function sisTeachersCard(users) {
  const t = users.filter((u) => u.role === 'teacher' && u.active);
  const none = t.filter((u) => u.sis_state === 'none'), errs = t.filter((u) => u.sis_state === 'error');
  return h('div', { class: 'card', id: 'sis-teachers' }, h('h3', {}, 'Teachers in the SIS'),
    h('p', { class: 'mute', style: 'margin-top:0;line-height:1.6' }, 'The SIS is the master list. Every active Instructor there is a teacher here, with classes from the Instructor log, and Sync roster brings in changes. Adding a teacher here, changing their classes or deactivating them updates their Instructor in the SIS. Each Instructor is tied to the teacher\'s Employee (found by email or mobile, or made in the Teaching department when gender and date of birth are filled in).'),
    h('p', { style: 'margin:0 0 10px' }, h('b', {}, t.length - none.length - errs.length), ' of ', t.length, ' active teachers are linked', errs.length ? [' · ', h('b', { class: 'pd' }, errs.length), ' retrying'] : ''),
    errs.map((u) => h('div', { class: 'small', style: 'margin-bottom:6px' }, h('b', {}, u.name), ': ', u.sis_error)),
    none.length > 0 && h('div', { class: 'row', style: 'gap:10px' },
      h('button', { class: 'btn', id: 'sis-all', onclick: async (e) => { if (await ask('Add ' + none.length + ' teachers to the SIS?', 'Each becomes an Instructor in the SIS, linked to the Employee with the same email or mobile number when there is one, with their classes from UpMark.', 'Add to SIS')) addToSIS(e.target, '/admin/users/sis-all'); } }, 'Add ' + none.length + ' to the SIS'),
      h('span', { class: 'small mute' }, 'Tip: run Sync roster first, so teachers who are already Instructors are linked rather than added again.')));
}
async function importPost(path, file, dry) {
  if (!file.files[0]) { toast('Choose a CSV or PDF file first', true); return null; }
  const fd = new FormData(); fd.append('file', file.files[0]);
  const res = await fetch('/api' + path + (dry ? '?dry=1' : ''), { method: 'POST', headers: { 'X-Requested-With': 'rea' }, credentials: 'same-origin', body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Import failed');
  return data;
}
function importCard() {
  const file = h('input', { type: 'file', accept: '.csv,.pdf,text/csv,application/pdf' });
  const out = h('div', { style: 'margin-top:10px' });
  const preview = async () => {
    try {
      const d = await importPost('/admin/users/import', file, true); if (!d) return;
      const n = d.rows.filter((r) => r.status === 'new').length;
      fill(out, h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Name', 'Mobile', 'Email', 'Result'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.rows.map((r) => h('tr', {}, h('td', {}, r.name), h('td', {}, r.mobile), h('td', {}, r.email), h('td', {}, r.status === 'new' ? 'Will be added' : r.status === 'exists' ? 'Skipped: ' + r.note : 'Invalid: ' + r.note)))))),
        h('button', { class: 'btn', style: 'margin-top:10px', disabled: n === 0, onclick: async () => { try { const x = await importPost('/admin/users/import', file, false); toast(x.added + ' teachers imported'); render(); } catch (e) { toast(e.message, true); } } }, 'Import ' + n + ' new teachers'));
    } catch (e) { toast(e.message, true); }
  };
  return h('div', { class: 'card' }, h('h3', {}, 'Import teachers (CSV or PDF)'),
    h('p', { class: 'mute small', style: 'margin-top:0' }, 'One teacher per row with a name and a 10-digit mobile number (email optional). You see a preview before anything is saved. PDFs must contain real text, not a scanned image.'),
    h('div', { class: 'row' }, file, h('button', { class: 'btn ghost', onclick: preview }, 'Preview')), out);
}
function studentImportCard() {
  const file = h('input', { type: 'file', accept: '.csv,.pdf,text/csv,application/pdf' });
  const out = h('div', { style: 'margin-top:10px' });
  const preview = async () => {
    try {
      const d = await importPost('/admin/students/import', file, true); if (!d) return;
      const n = d.rows.filter((r) => r.status === 'new').length;
      fill(out, h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Roll', 'Admission no.', 'Name', 'Class', 'Section', 'Result'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.rows.map((r) => h('tr', {}, h('td', {}, r.roll_no), h('td', {}, r.admission_no), h('td', {}, r.name), h('td', {}, r.class_name), h('td', {}, r.section), h('td', {}, r.status === 'new' ? 'Will be added' : r.status === 'exists' ? 'Skipped: ' + r.note : 'Invalid: ' + r.note)))))),
        h('button', { class: 'btn', style: 'margin-top:10px', disabled: n === 0, onclick: async () => { try { const x = await importPost('/admin/students/import', file, false); toast(x.added + ' students imported'); render(); } catch (e) { toast(e.message, true); } } }, 'Import ' + n + ' new students'));
    } catch (e) { toast(e.message, true); }
  };
  return h('div', { class: 'card' }, h('h3', {}, 'Import students (CSV or PDF)'),
    h('p', { class: 'mute small', style: 'margin-top:0' }, 'One student per row: roll no., admission no., name, class and section (the class and section must already exist, e.g. 5TH A). Review the preview first. Students added this way live in this app only: their marks are saved here but cannot be pushed to Frappe until the student exists there (use the Frappe Student ID as the admission no. and the next fetch will match them).'),
    h('div', { class: 'row' }, file, h('button', { class: 'btn ghost', onclick: preview }, 'Preview')), out);
}
// charts use one quiet scale (warm grey to deep olive), never the status colours
const TAGS = { below: ['Below average', 'var(--dv1)'], average: ['Average', 'var(--dv2)'], excellent: ['Excellent', 'var(--dv3)'] };
function tagLegend() { return h('div', { class: 'row', style: 'gap:14px;flex-wrap:wrap' }, Object.values(TAGS).map(([l, c]) => h('span', { class: 'small' }, h('span', { style: 'display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;background:' + c }), l))); }
function stackBar(t) {
  const n = t.below + t.average + t.excellent;
  if (!n) return h('span', { class: 'mute small' }, t.absent ? t.absent + ' absent / exempt' : 'no marks');
  const seg = (k) => h('div', { title: TAGS[k][0] + ': ' + t[k], style: 'height:100%;background:' + TAGS[k][1] + ';width:' + (t[k] / n * 100) + '%' });
  return h('div', { style: 'display:flex;height:16px;border-radius:8px;overflow:hidden;background:var(--key);min-width:140px;flex:1;gap:2px' }, seg('below'), seg('average'), seg('excellent'));
}
function barRows(list, nameKey) {
  return list.length === 0 ? emptyState('chart', 'No submitted tests in this period.') : list.map((t) => h('div', { class: 'row', style: 'flex-wrap:nowrap;margin:8px 0;gap:12px' },
    h('div', { style: 'width:130px;flex:none;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, t[nameKey]), stackBar(t),
    h('div', { class: 'small mute', style: 'width:150px;flex:none;text-align:right' }, 'avg ' + t.avg + '% · ' + t.below + ' / ' + t.average + ' / ' + t.excellent)));
}
function donut(o) {
  const n = o.below + o.average + o.excellent;
  const a = n ? o.below / n * 100 : 0, b = n ? a + o.average / n * 100 : 0;
  const bg = n ? 'conic-gradient(' + TAGS.below[1] + ' 0 ' + a + '%,' + TAGS.average[1] + ' ' + a + '% ' + b + '%,' + TAGS.excellent[1] + ' ' + b + '% 100%)' : 'var(--key)';
  return h('div', { style: 'width:170px;height:170px;border-radius:50%;flex:none;display:grid;place-items:center;background:' + bg }, h('div', { style: 'width:110px;height:110px;border-radius:50%;background:var(--card);display:grid;place-items:center;text-align:center' }, h('div', {}, h('div', { class: 'disp', style: 'font-size:2rem' }, o.avg + '%'), h('div', { class: 'small mute' }, 'average'))));
}
async function pgAdminAnalysis() {
  const days = h('select', { style: 'width:auto' }, [[7, 'Last 7 days'], [14, 'Last 14 days'], [30, 'Last 30 days']].map(([v, l]) => h('option', { value: v }, l)));
  days.value = S.anDays || 7;
  days.onchange = () => { S.anDays = days.value; render(); };
  const d = await api('GET', '/admin/analysis?days=' + days.value);
  const o = d.overall, n = o.below + o.average + o.excellent;
  const maxT = Math.max(1, ...d.daily.map((x) => x.tests));
  shellMount({ title: 'Weekly analysis', sub: 'Performance of submitted tests', cta: days, content: [
    h('div', { class: 'stats' }, statCard('', d.tests, 'Tests submitted', 'in the last ' + d.days + ' days', 't-sky'), statCard('', n, 'Marks analysed', o.absent + ' absent / exempt'), statCard('', o.avg + '%', 'Average score', ''), statCard('', o.below, 'Below average', 'students to watch', o.below ? 't-pink' : '')),
    h('div', { class: 'card' }, h('h3', {}, 'Overall'), n === 0 ? emptyState('chart', 'No sent tests in this period yet.') :
      h('div', { class: 'row', style: 'gap:28px;align-items:center;flex-wrap:wrap' }, donut(o), h('div', {}, Object.keys(TAGS).map((k) => h('div', { style: 'margin:6px 0' }, h('span', { style: 'display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:8px;background:' + TAGS[k][1] }), h('b', {}, TAGS[k][0]), ' · ' + o[k] + ' (' + Math.round(o[k] / n * 100) + '%)')),
        h('div', { class: 'small mute', style: 'margin-top:8px' }, 'Below average is under ' + d.rules.below_under + '%, average ' + d.rules.below_under + '–' + (d.rules.excellent_from - 0.01) + '%, excellent ' + d.rules.excellent_from + '% and above.')))),
    h('div', { class: 'card' }, h('h3', {}, 'Tests per day'), h('div', { style: 'display:flex;align-items:flex-end;gap:8px;height:120px;margin-top:10px' },
      d.daily.map((x) => h('div', { style: 'flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;min-width:0' },
        h('div', { class: 'small' }, x.tests || ''), h('div', { title: x.tests + ' tests', style: 'width:100%;max-width:46px;border-radius:10px 10px 4px 4px;background:var(--dv3);height:' + (x.tests ? Math.max(6, x.tests / maxT * 80) : 2) + 'px;opacity:' + (x.tests ? 1 : .3) }),
        h('div', { class: 'small mute', style: 'margin-top:4px' }, x.date.slice(8) + '/' + x.date.slice(5, 7)))))),
    h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', { style: 'margin:0' }, 'By class'), tagLegend()), barRows(d.by_class, 'label')),
    h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', { style: 'margin:0' }, 'By subject'), tagLegend()), barRows(d.by_subject, 'label')),
    h('div', { class: 'card' }, h('h3', {}, 'By teacher'), d.teachers.length === 0 ? emptyState('teacher', 'No submitted tests in this period.') :
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Teacher', 'Tests', 'Average', 'Below', 'Average', 'Excellent'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.teachers.map((t) => h('tr', {}, h('td', {}, t.name), h('td', {}, t.tests), h('td', {}, t.avg + '%'), h('td', {}, t.below), h('td', {}, t.average), h('td', {}, t.excellent))))))),
    h('div', { class: 'card' }, h('h3', {}, 'Students to watch (' + d.weak_total + ')'), d.weak.length === 0 ? emptyState('check', 'No students below ' + d.rules.below_under + '%.') :
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Student', 'Roll', 'Class', 'Subject', 'Score'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.weak.map((w) => h('tr', {}, h('td', {}, w.name), h('td', {}, w.roll), h('td', {}, w.class), h('td', {}, w.subject), h('td', {}, h('span', { class: 'badge s-attn' }, w.pct + '%')))))))),
  ] });
}
async function pgAdminStudents() {
  const cls = await api('GET', '/admin/classes');
  const sel = h('select', {}, h('option', { value: '' }, 'All classes'), cls.classes.map((c) => h('option', { value: c.class_name + '\x00' + c.section }, c.label + ' (' + c.students + ')')));
  const q = h('input', { placeholder: 'Search name or admission no.', type: 'search' });
  const list = h('div');
  const load = async () => {
    const [c, sc] = sel.value.split('\x00');
    const d = await api('GET', '/admin/students?q=' + encodeURIComponent(q.value) + (sel.value ? '&class_name=' + encodeURIComponent(c) + '&section=' + encodeURIComponent(sc) : ''));
    fill(list, h('div', { class: 'small mute', style: 'margin:10px 0' }, d.total + ' students' + (d.total > d.students.length ? ' (showing first ' + d.students.length + ')' : '')),
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Class', 'Section', 'Roll', 'Admission no.', 'Name'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.students.map((s) => h('tr', {}, h('td', {}, s.class_name), h('td', {}, s.section), h('td', {}, s.roll_no), h('td', {}, s.admission_no), h('td', {}, s.name)))))));
  };
  sel.onchange = load; q.oninput = load;
  const o = S.counts;
  shellMount({ title: 'Students', sub: 'Roster fetched from Frappe', content: [
    h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('div', {}, h('b', {}, 'Frappe ERP'), h('div', { class: 'small mute' }, o.frappe_configured ? 'Connected. Last fetch: ' + (o.last_master_sync ? fmtTs(o.last_master_sync) : 'never') : 'Not configured (FRAPPE_URL / FRAPPE_API_KEY / FRAPPE_API_SECRET)')),
      h('button', { class: 'btn', disabled: !o.frappe_configured, onclick: (e) => runMasterSync(e.target) }, 'Fetch students from Frappe'))),
    studentImportCard(),
    h('div', { class: 'card' }, h('div', { class: 'row' }, h('div', { style: 'flex:1;min-width:180px' }, sel), h('div', { style: 'flex:2;min-width:180px' }, q)), list)] });
  load();
}
async function allocEditor(holder, u, scope) {
  if (holder.childNodes.length) return fill(holder);
  const cur = (await api('GET', '/admin/users/' + u.id + '/allocations')).allocations;
  const sel = new Set(cur.map((a) => a.class_name + '\x00' + a.section + '\x00' + a.subject));
  add(holder, h('div', { style: 'margin-top:10px' }, scope.groups.map((g) => {
    const box = h('div', { class: 'chips', style: 'margin-top:8px' });
    const drawChips = () => fill(box, g.subjects.map((s) => { const k = g.class_name + '\x00' + g.section + '\x00' + s; return h('button', { class: 'chip' + (sel.has(k) ? ' on' : ''), onclick: () => { sel.has(k) ? sel.delete(k) : sel.add(k); drawChips(); } }, s); }));
    drawChips();
    return h('details', { open: g.subjects.some((s) => sel.has(g.class_name + '\x00' + g.section + '\x00' + s)) }, h('summary', {}, g.label), box);
  }), h('button', { class: 'btn', style: 'margin-top:10px', onclick: async () => {
    const allocations = [...sel].map((k) => { const [class_name, section, subject] = k.split('\x00'); return { class_name, section, subject }; });
    try { await api('PUT', '/admin/users/' + u.id + '/allocations', { allocations }); toast('Allocations saved'); render(); } catch (e) { toast(e.message, true); } } }, 'Save allocations')));
}
// ---------- insights: teaching effectiveness, marking turnaround, test quality, subjects and parent engagement ----------
const INS = { tab: 'school', days: 30, period: 'week', back: '' };
const FLAG = { too_easy: 'Too easy', too_hard: 'Too hard', low_spread: 'Marks bunched together', weak_discrimination: 'Does not separate strong from weak', many_zeros: 'Many zeros', high_absence: 'High absence' };
const VERDICT = { above: ['Above typical', 's-done'], typical: ['Typical', ''], below: ['Below typical', 's-attn'], too_few_marks: ['Too few marks yet', 'mute'] };
const nn = (v, suf = '') => (v === null || v === undefined ? '—' : v + suf);
const sg = (v, suf = '') => (v === null || v === undefined ? '—' : (v > 0 ? '+' : '') + v + suf);
const vBadge = (v) => { const [t, c] = VERDICT[v] || VERDICT.too_few_marks; return h('span', { class: 'badge ' + c }, t); };
const flagChips = (fl) => h('div', { class: 'chips' }, fl.map((f) => h('span', { class: 'chip on', style: 'cursor:default' }, FLAG[f] || f)));
const daysPills = (cur, on) => h('div', { class: 'pills', role: 'group', 'aria-label': 'Period' }, [7, 30, 90].map((d) => h('button', { class: 'pill sm' + (cur === d ? ' on' : ''), onclick: () => on(d) }, 'Last ' + d + ' days')));
const statLine = (label, value, hint) => h('div', { style: 'display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid var(--line)' }, h('span', { class: 'mute' }, label), h('b', { title: hint || '' }, value));

// A teacher's own numbers, on their Today screen. Only that teacher's own data.
async function teacherInsightCard(box) {
  let d; try { d = await api('GET', '/insights/me?days=' + INS.days); } catch (_) { return; }
  const m = d.me;
  if (!m || (!m.effectiveness.scored_marks && !m.turnaround.tests)) return fill(box, h('div', { class: 'card', id: 'my-insights' }, h('h3', {}, 'My teaching'), emptyState('chart', 'Your numbers appear here once your first test is approved.')));
  const e = m.effectiveness, t = m.turnaround, q = m.test_quality;
  const worst = (d.tests || []).filter((x) => x.verdict === 'review').slice(0, 3);
  fill(box, h('div', { class: 'card', id: 'my-insights' }, h('div', { class: 'row sp' }, h('h3', { style: 'margin:0' }, 'My teaching'), daysPills(INS.days, (x) => { INS.days = x; teacherInsightCard(box); })),
    h('div', { style: 'margin-top:10px' },
      h('div', { class: 'row sp' }, h('b', {}, 'How my students do'), vBadge(e.verdict)),
      statLine('Average in my subjects', nn(e.avg_pct, '%')),
      statLine('Against the class in the same subject', sg(e.vs_class_pct, ' pts'), 'My average minus the average of every section of that class'),
      statLine('Against students\' other subjects', sg(e.value_add_pts, ' pts'), 'Points my students score above or below their own average in other subjects'),
      e.verdict === 'too_few_marks' && h('div', { class: 'small mute', style: 'margin-top:6px' }, 'This is judged once there are ' + e.min_marks + ' marks. So far: ' + e.scored_marks + '.'),
      h('div', { class: 'row sp', style: 'margin-top:14px' }, h('b', {}, 'Marking turnaround')),
      statLine('Median days from test to locked sheet', nn(t.median_days_to_lock), 'Target: within ' + t.target_days + ' days'),
      statLine('Locked within ' + t.target_days + ' days', nn(t.on_time_pct, '%')),
      statLine('Old drafts still open', t.stale_drafts || '0'),
      h('div', { class: 'row sp', style: 'margin-top:14px' }, h('b', {}, 'Test quality')),
      statLine('Tests worth a second look', q.flagged + ' of ' + q.tests),
      statLine('Average spread of marks', nn(q.avg_std_dev, ' pts'), 'Higher means the test separates students better'),
      worst.length > 0 && h('div', { style: 'margin-top:10px' }, worst.map((x) => h('div', { class: 'li', style: 'display:block' }, h('b', {}, x.class + (x.section ? '-' + x.section : '') + ' · ' + x.subject + ' · ' + x.test), h('div', { class: 'small mute' }, insDate(x.date)), flagChips(x.flags)))))));
}
const insDate = (d) => (d ? new Date(d + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');

async function pgAdminInsights() {
  const body = h('div'), head = h('div');
  const tabs = [['school', 'School'], ['teachers', 'Teachers'], ['classes', 'Classes'], ['tests', 'Tests to review']];
  let turn = 0;
  const draw = async () => {
    const mine = ++turn, show = (x) => { if (mine === turn) fill(body, x); };
    fill(head, h('div', { class: 'row sp noprint', style: 'flex-wrap:wrap;gap:10px' }, h('div', { class: 'pills', role: 'tablist' }, tabs.map(([k, l]) => h('button', { class: 'pill' + (INS.tab === k ? ' on' : ''), role: 'tab', id: 'ins-' + k, onclick: () => { INS.tab = k; draw(); } }, l))),
      INS.tab === 'school' ? h('div', { class: 'pills', role: 'group', 'aria-label': 'Period' }, SPERIOD.map(([k, l]) => h('button', { class: 'pill sm' + (INS.period === k ? ' on' : ''), id: 'per-' + k, onclick: () => { INS.period = k; INS.back = ''; draw(); } }, l)))
        : daysPills(INS.days, (d) => { INS.days = d; draw(); })));
    fill(body, h('div', { class: 'mute', style: 'padding:20px' }, 'Loading…'));
    try {
      if (INS.tab === 'school') show(insightSchool(await api('GET', '/admin/insights/school?period=' + INS.period + (INS.back === '' ? '' : '&back=' + INS.back)), draw));
      else if (INS.tab === 'classes') show(await insightClasses());
      else { const tab = INS.tab, d = await api('GET', '/admin/insights/teachers?days=' + INS.days); show(tab === 'teachers' ? insightTeachers(d) : insightTests(d)); }
    } catch (e) { show(h('div', { class: 'banner bad' }, e.message)); }
  };
  shellMount({ title: 'Insights', sub: 'How the school, teaching, tests and parents are doing. Approved tests only.', content: [head, body] });
  draw();
}
// ---- the whole school: a week, month, quarter or the session, with what moved and what to do ----
const SPERIOD = [['week', 'Week'], ['month', 'Month'], ['quarter', 'Quarter'], ['till_date', 'Till date']];
const SVERDICT = { up: ['Improving', 's-done'], down: ['Slipping', 's-attn'], steady: ['Steady', ''], different_mix: ['Not comparable', 's-wait'], no_comparison: ['Nothing to compare yet', ''] };
const REASON = { both: 'Sliding and low in several subjects', sliding: 'Sliding faster than the class', low: 'Low in several subjects' };
const many = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');
function insightSchool(d, redraw) {
  const p = d.period, s = d.school, b = s.bands, pb = d.compared_with.basis === 'halves' ? null : s.prev_bands, session = p.kind === 'till_date';
  const go2 = (n) => { INS.back = n; redraw(); };
  const nav = h('div', { class: 'row sp', style: 'margin:4px 0 12px;flex-wrap:wrap;gap:10px' },
    h('div', { class: 'row', style: 'gap:8px;align-items:center' },
      h('button', { class: 'btn sm ghost noprint', id: 'per-older', 'aria-label': 'Earlier period', disabled: !p.has_older, onclick: () => go2(p.back + 1) }, icon('back')),
      h('b', { id: 'per-label', style: 'font-size:1.1rem' }, p.label),
      h('button', { class: 'btn sm ghost noprint', id: 'per-newer', 'aria-label': 'Later period', disabled: !p.has_newer, onclick: () => go2(p.back - 1) }, icon('arrow')),
      p.in_progress && h('span', { class: 'badge s-prog' }, session ? 'Up to ' + insDate(p.to) : 'In progress')),
    h('button', { class: 'btn sm ghost noprint', onclick: () => window.print() }, 'Print'));
  if (!s.marks) return [nav, h('div', { class: 'card' }, emptyState('chart', 'No approved marks in this period yet.' + (s.waiting_approval ? ' ' + s.waiting_approval + ' locked and waiting for your approval.' : '')))];
  const [vt, vc] = SVERDICT[s.verdict];
  const was = (now, old, suf = '%') => (old == null || now == null || d.compared_with.new_session ? '' : 'was ' + old + suf);
  const change = d.compared_with.basis === 'halves' ? 'Later half against the earlier half' : 'Against ' + d.compared_with.label;
  const why = (x) => [x.why, x.do && h('div', { class: 'sch-do' }, x.do)];
  const mover = (m) => h('div', { class: 'li' }, h('div', {}, h('b', {}, m.class + ' ' + m.subject), h('div', { class: 'small mute' }, m.prev_pct + '% → ' + m.avg_pct + '% · ' + m.tests + (m.tests === 1 ? ' test' : ' tests'))), h('b', { class: m.change > 0 ? 'pm' : 'pd' }, sg(m.change)));
  const T = d.teachers;
  return [nav,
    h('div', { class: 'card', id: 'sch-head' }, h('div', { class: 'row sp', style: 'flex-wrap:wrap;gap:10px;align-items:flex-start' }, h('p', { class: 'sch-say' }, d.headline), h('span', { class: 'badge ' + vc }, vt)),
      s.coverage_pct != null && h('div', { class: 'small mute' }, 'Like for like covers ' + s.coverage_pct + '% of ' + (session ? 'the later half\'s' : 'this period\'s') + ' marks: the same classes and subjects tested both times.')),
    h('div', { class: 'stats' },
      statCard('chart', nn(s.avg_pct, '%'), 'School average', was(s.avg_pct, pb && d.compared_with.avg_pct)),
      statCard('pulse', sg(s.fair_change), 'Like-for-like change', change),
      statCard('alert', nn(b.below_pct, '%'), 'Marks under ' + d.rules.below_under + '%', was(b.below_pct, pb && pb.below_pct)),
      statCard('star', nn(b.excellent_pct, '%'), 'Marks ' + d.rules.excellent_from + '% and up', was(b.excellent_pct, pb && pb.excellent_pct)),
      statCard('list', s.tests, 'Tests approved', s.prev_tests != null && !d.compared_with.new_session ? s.prev_tests + (p.in_progress ? ' by this point last time' : ' the time before') : s.marks + ' marks'),
      statCard('student', s.students_tested + ' of ' + s.students, 'Students tested', nn(b.absent_pct, '%') + ' of papers missed')),
    h('div', { class: 'cols' },
      h('div', { class: 'card', id: 'sch-focus' }, h('h3', {}, 'Focus on'), d.focus.length === 0 ? h('div', { class: 'mute' }, 'Nothing stands out enough to act on.') :
        h('ol', { class: 'sch-list' }, d.focus.map((x) => h('li', { 'data-kind': x.kind }, h('b', {}, x.title), h('div', { class: 'small' }, why(x)))))),
      h('div', { class: 'card', id: 'sch-leave' }, h('h3', {}, 'Leave alone'), d.leave.length === 0 ? h('div', { class: 'mute' }, 'Nothing to set aside this time.') :
        d.leave.map((x) => h('div', { class: 'li', style: 'display:block', 'data-kind': x.kind }, h('b', {}, x.title), h('div', { class: 'small mute' }, x.why))))),
    d.trend.filter((t) => t.avg_pct != null).length > 1 && h('div', { class: 'card' }, h('h3', {}, 'School average, ' + ({ week: 'week by week', month: 'month by month', quarter: 'quarter by quarter', till_date: 'month by month' })[p.kind]), trendChart(d.trend),
      h('div', { class: 'small mute', style: 'margin-top:8px' }, 'This is the plain average, so it also moves when different classes or subjects are tested.')),
    h('div', { class: 'card', id: 'sch-teachers' }, h('h3', {}, 'Teachers unlike parallel subjects'),
      h('p', { class: 'small mute', style: 'line-height:1.6;margin:0 0 6px' }, 'The same students, in this teacher\'s subject against the subjects other teachers take in that class. Listed when the gap is ' + d.rules.gap_pts + ' points or more on the same side for ' + T.need + ' tested ' + T.step + 's in a row' + (T.need > 2 ? '; ' + (T.need - 1) + ' in a row is on watch' : '') + '. A ' + T.step + ' just under the line does not break the run. A prompt for a conversation, not a grade.'),
      T.atypical.length === 0 ? h('div', { class: 'mute', style: 'padding:8px 0' }, T.judged ? 'No teacher stands apart. ' + many(T.judged, 'class-subject') + ' compared.' : 'Not enough tests yet to compare teachers over ' + T.need + ' ' + T.step + 's.') : [
        T.atypical.every((t) => t.status === 'watch') && h('div', { class: 'mute', style: 'padding:8px 0' }, 'No pattern has lasted ' + T.need + ' ' + T.step + 's yet.'),
        T.atypical.filter((t) => t.status !== 'watch').map((t) => teacherPattern(t, T.step)),
        T.atypical.some((t) => t.status === 'watch') && h('details', { id: 'sch-watch', style: 'margin-top:10px' }, h('summary', {}, 'On watch: ' + T.atypical.filter((t) => t.status === 'watch').length + ' that may be starting'), T.atypical.filter((t) => t.status === 'watch').map((t) => teacherPattern(t, T.step)))],
      (T.too_early > 0 || T.no_comparison > 0) && h('div', { class: 'small mute', style: 'margin-top:10px' }, 'Not judged: ' + [T.too_early && many(T.too_early, 'class-subject') + ' with too few tests so far', T.no_comparison && many(T.no_comparison, 'class-subject') + ' with no other teacher\'s subject to compare with'].filter(Boolean).join(', ') + '.')),
    (d.moved_down.length > 0 || d.moved_up.length > 0) && h('div', { class: 'cols', style: 'grid-template-columns:repeat(auto-fit,minmax(280px,1fr))' },
      h('div', { class: 'card' }, h('h3', {}, 'Pulled the school down'), d.moved_down.length ? d.moved_down.map(mover) : h('div', { class: 'mute' }, 'Nothing fell by ' + d.rules.school_move + ' points or more.')),
      h('div', { class: 'card' }, h('h3', {}, 'Lifted the school'), d.moved_up.length ? d.moved_up.map(mover) : h('div', { class: 'mute' }, 'Nothing rose by ' + d.rules.school_move + ' points or more.'))),
    schoolMap(d),
    h('div', { class: 'card' }, h('h3', {}, 'Subjects'), h('div', { class: 'tscroll' }, h('table', { class: 'tbl', id: 'sch-subjects' }, h('thead', {}, h('tr', {}, ['Subject', 'Average', 'Like-for-like change', 'Against students\' other subjects', 'Classes behind', 'Under ' + d.rules.below_under + '%', 'Tests'].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.subjects.map((x) => h('tr', {}, h('td', {}, h('b', {}, x.subject)), h('td', { class: 'num' }, nn(x.avg_pct, '%')), h('td', { class: 'num' }, sg(x.fair_change)), h('td', { class: 'num' }, sg(x.gap)), h('td', { class: 'num' }, x.classes ? x.low_classes + ' of ' + x.classes : '—'), h('td', { class: 'num' }, nn(x.below_pct, '%')), h('td', { class: 'num' }, x.tests))))))),
    h('div', { class: 'card', id: 'sch-students' }, h('h3', {}, 'Students to catch early (' + d.students_total + ')'), d.students_total === 0 ? h('div', { class: 'mute' }, 'No student is sliding away from their class or low in several subjects.') : [
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Student', 'Class', 'Average', 'Change', 'Why', 'Under ' + d.rules.below_under + '% in'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.students.map((x) => h('tr', {}, h('td', {}, h('b', {}, x.student), h('div', { class: 'small mute' }, 'Roll ' + x.roll)), h('td', {}, x.class), h('td', { class: 'num' }, x.avg_pct + '%'), h('td', { class: 'num' }, sg(x.change)), h('td', {}, REASON[x.reason]), h('td', {}, (x.low_subjects || []).join(', ') || '—')))))),
      d.students_total > d.students.length && h('div', { class: 'small mute', style: 'margin-top:8px' }, 'Showing the ' + d.students.length + ' most urgent.')]),
    (d.parents.seen_pct != null || (s.untested || []).length > 0) && h('div', { class: 'card' }, h('h3', {}, 'Also worth knowing'),
      d.parents.seen_pct != null && statLine('Weekly reports opened by parents', d.parents.seen_pct + '%' + (d.parents.prev_pct != null ? ' (was ' + d.parents.prev_pct + '%)' : '')),
      (s.untested || []).length > 0 && h('details', { style: 'padding:8px 0' }, h('summary', {}, many(s.untested.length, 'class-subject') + ' with no test in this period'), h('div', { class: 'small mute', style: 'margin-top:6px;line-height:1.7' }, s.untested.join(', ')))),
  ];
}
function teacherPattern(t, step) {
  const low = t.direction === 'below';
  return h('div', { class: 'li', style: 'display:block', 'data-teacher': t.teacher, 'data-dir': t.direction },
    h('div', { class: 'row', style: 'flex-wrap:wrap;gap:8px;align-items:center' }, h('b', {}, t.teacher || 'Unknown'), h('span', { class: 'badge ' + (low ? 's-attn' : 's-done') }, low ? 'Below parallel subjects' : 'Above parallel subjects'), t.status === 'watch' && h('span', { class: 'badge s-prog' }, 'On watch'), t.scope === 'subject' && h('span', { class: 'badge s-info' }, 'Subject-wide')),
    t.patterns.map((p) => h('div', { class: 'sch-pat' }, h('div', {}, h('b', {}, p.class + ' ' + p.subject), h('div', { class: 'small mute' }, sg(p.avg_gap) + ' pts over ' + p.streak + ' ' + step + 's · against ' + p.parallel.join(', ') + (p.same_subject_gap != null ? ' · same subject elsewhere ' + sg(p.same_subject_gap) : ''))),
      h('div', { class: 'sch-steps' }, p.points.map((x) => h('span', { class: x.side < 0 ? 'lo' : x.side > 0 ? 'hi' : '', title: x.label + ': ' + sg(x.gap) + ' points, ' + x.students + ' students, average ' + x.avg_pct + '%' }, sg(x.gap), h('small', {}, x.label)))))),
    h('div', { class: 'small', style: 'margin-top:6px' }, t.note));
}
// one line, the last point named; hover or tab to any point for its numbers, and the same numbers are in the table below it
function trendChart(tr) {
  const W0 = 720, H = 190, L = 34, R = 46, T = 18, B = 26, v = tr.map((t) => t.avg_pct), have = v.filter((x) => x != null);
  const lo = Math.max(0, Math.floor((Math.min(...have) - 5) / 10) * 10), hi = Math.min(100, Math.ceil((Math.max(...have) + 5) / 10) * 10);
  const X = (i) => L + (tr.length === 1 ? 0 : i * (W0 - L - R) / (tr.length - 1)), Y = (x) => T + (hi - x) / (hi - lo) * (H - T - B);
  const s = svgEl('svg', { viewBox: '0 0 ' + W0 + ' ' + H, class: 'sch-chart', role: 'img', 'aria-label': 'School average: ' + tr.filter((t) => t.avg_pct != null).map((t) => t.label + ' ' + t.avg_pct + '%').join(', ') });
  const txt = (x, y, t, a, c) => { const e = svgEl('text', { x, y, 'text-anchor': a, class: c || '' }); e.textContent = t; return e; };
  for (const g of [lo, (lo + hi) / 2, hi]) s.append(svgEl('line', { x1: L, x2: W0 - R, y1: Y(g), y2: Y(g), class: 'grid' }), txt(L - 6, Y(g) + 4, g, 'end'));
  let path = '', pen = false;
  tr.forEach((t, i) => { if (t.avg_pct == null) { pen = false; return; } path += (pen ? 'L' : 'M') + X(i) + ' ' + Y(t.avg_pct); pen = true; });
  s.append(svgEl('path', { d: path, class: 'line' }));
  const tip = h('div', { class: 'sch-tip', role: 'status' });
  const box = h('div', { class: 'sch-wrap' }, s, tip);
  const last = v.length - 1 - [...v].reverse().findIndex((x) => x != null);
  tr.forEach((t, i) => {
    if (tr.length <= 6 || i % 2 === (tr.length - 1) % 2) s.append(txt(X(i), H - 6, t.label.split(' · ').pop(), i === 0 ? 'start' : i === tr.length - 1 ? 'end' : 'middle'));
    if (t.avg_pct == null) return;
    s.append(svgEl('circle', { cx: X(i), cy: Y(t.avg_pct), r: 4.5, class: 'dot' }));
    if (i === last) s.append(txt(X(i) + 9, Y(t.avg_pct) + 4, t.avg_pct + '%', 'start', 'end'));
    const hit = svgEl('rect', { x: X(i) - 24, y: 0, width: 48, height: H, fill: 'transparent', tabindex: 0, 'aria-label': t.label + ': ' + t.avg_pct + '%' });
    const on = () => { fill(tip, h('b', {}, t.label), ' ' + t.avg_pct + '% · ' + t.tests + (t.tests === 1 ? ' test' : ' tests') + ' · ' + t.below_pct + '% low marks'); tip.style.display = 'block'; tip.style.left = Math.min(78, Math.max(0, X(i) / W0 * 100 - 12)) + '%'; };
    const off = () => { tip.style.display = 'none'; };
    hit.addEventListener('pointerenter', on); hit.addEventListener('pointerleave', off); hit.addEventListener('focus', on); hit.addEventListener('blur', off);
    s.append(hit);
  });
  return [box, h('details', { class: 'small', style: 'margin-top:6px' }, h('summary', { class: 'mute' }, 'Show as a table'), h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Period', 'Average', 'Under 40%', '75% and up', 'Tests'].map((x) => h('th', {}, x)))),
    h('tbody', {}, tr.map((t) => h('tr', {}, h('td', {}, t.label), h('td', { class: 'num' }, nn(t.avg_pct, '%')), h('td', { class: 'num' }, nn(t.below_pct, '%')), h('td', { class: 'num' }, nn(t.excellent_pct, '%')), h('td', { class: 'num' }, t.tests)))))))];
}
// every class against every subject. A cell is marked only when the class is clearly behind or ahead of its own other subjects.
function schoolMap(d) {
  const subs = d.subjects.map((x) => x.subject);
  return h('div', { class: 'card', id: 'sch-map' }, h('h3', {}, 'Class by subject'),
    h('div', { class: 'tscroll' }, h('table', { class: 'tbl sch-map' }, h('thead', {}, h('tr', {}, h('th', {}, 'Class'), h('th', {}, 'All'), subs.map((x) => h('th', {}, x)))),
      h('tbody', {}, d.classes.map((c) => h('tr', {}, h('td', {}, h('b', {}, c.class)), h('td', { class: 'num' }, h('b', {}, nn(c.avg_pct, '%')), c.fair_change != null && h('div', { class: 'small mute' }, sg(c.fair_change))),
        subs.map((x) => { const v = c.subjects[x]; if (!v) return h('td', { class: 'mute' }, '·');
          return h('td', { class: 'num' }, h('div', { class: 'cell' + (v.side < 0 ? ' lo' : v.side > 0 ? ' hi' : ''), title: c.class + ' ' + x + ': ' + v.avg_pct + '%, ' + (v.gap == null ? 'no other subject to compare with' : sg(v.gap) + ' points against their other subjects') + ', ' + v.tests + (v.tests === 1 ? ' test' : ' tests') }, (v.side < 0 ? '▼ ' : v.side > 0 ? '▲ ' : '') + v.avg_pct + '%', v.change != null && h('small', {}, sg(v.change)))); })))))),
    h('div', { class: 'small mute', style: 'margin-top:10px;line-height:1.6' }, '▼ the class scores clearly lower here than in its other subjects, ▲ clearly higher. The small number is the change ' + (d.compared_with.basis === 'halves' ? 'from the earlier to the later half of the session.' : 'since ' + d.compared_with.label + '.') + ' A dot means no approved test.'));
}
function insightTeachers(d) {
  const s = d.school, r = d.rules;
  return [
    h('div', { class: 'tiles2', style: 'margin:12px 0' }, statCard('chart', nn(s.avg_pct, '%'), 'School average', 'approved tests'), statCard('clock', nn(s.median_days_to_lock), 'Median days to lock', 'target ' + r.lock_target_days), statCard('list', s.sheets_to_review + ' of ' + s.sheets, 'Tests to review', 'see the Tests tab', s.sheets_to_review ? 'warn' : '')),
    h('div', { class: 'card' }, h('h3', {}, 'Teachers'), d.teachers.length === 0 ? emptyState('teacher', 'No tests in this period yet.') :
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl', id: 'ins-teachers' }, h('thead', {}, h('tr', {}, ['Teacher', 'Marks', 'Average', 'Vs class', 'Vs own other subjects', 'Days to lock', 'On time', 'Waiting', 'Tests to review'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.teachers.map((t) => {
          const e = t.effectiveness, u = t.turnaround, q = t.test_quality;
          return h('tr', { 'data-teacher': t.teacher }, h('td', {}, h('b', {}, t.teacher || 'Unknown'), h('div', { class: 'small mute' }, t.assignments.slice(0, 3).join(', ') + (t.assignments.length > 3 ? ' +' + (t.assignments.length - 3) : ''))),
            h('td', {}, e.scored_marks), h('td', {}, nn(e.avg_pct, '%'), e.delta_avg_pct != null && h('div', { class: 'small mute' }, sg(e.delta_avg_pct) + ' vs before')),
            h('td', {}, sg(e.vs_class_pct)), h('td', {}, sg(e.value_add_pts), h('div', {}, vBadge(e.verdict))),
            h('td', {}, nn(u.median_days_to_lock)), h('td', {}, nn(u.on_time_pct, '%')),
            h('td', {}, (u.pending_approval ? u.pending_approval + ' with admin' : '') + (u.stale_drafts ? (u.pending_approval ? ' · ' : '') + u.stale_drafts + ' old draft' + (u.stale_drafts > 1 ? 's' : '') : '') || '—'),
            h('td', {}, q.tests ? q.flagged + ' of ' + q.tests : '—'));
        })))),
      h('div', { class: 'small mute', style: 'margin-top:10px;line-height:1.6' }, '"Vs class" is the teacher\'s average minus the average of every section of that class in the same subject. "Vs own other subjects" is how far the same students score above or below their own average elsewhere, which cancels out strong or weak classes. Both need ' + r.effectiveness_min_marks + ' marks before they are judged. This is a prompt for a conversation, not a grade.')),
  ];
}
function insightTests(d) {
  return h('div', { class: 'card' }, h('h3', {}, 'Tests to review (' + d.tests.filter((x) => x.verdict === 'review').length + ')'),
    d.tests.length === 0 ? emptyState('list', 'No tests in this period yet.') : h('div', { class: 'tscroll' }, h('table', { class: 'tbl', id: 'ins-tests' }, h('thead', {}, h('tr', {}, ['Test', 'Teacher', 'Date', 'Marks', 'Average', 'Spread', 'Zeros', 'Separates', 'Notes'].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.tests.slice(0, 120).map((x) => h('tr', {}, h('td', {}, h('b', {}, x.class + (x.section ? '-' + x.section : '') + ' · ' + x.subject), h('div', { class: 'small mute' }, x.test)), h('td', {}, x.teacher), h('td', {}, insDate(x.date)), h('td', {}, x.scored + (x.absent ? ' (+' + x.absent + ' absent)' : '')),
        h('td', {}, nn(x.avg_pct, '%')), h('td', {}, nn(x.std_dev)), h('td', {}, nn(x.zeros_pct, '%')), h('td', {}, nn(x.discrimination)), h('td', {}, x.flags.length ? flagChips(x.flags) : h('span', { class: 'mute' }, 'Fine'))))))),
    h('div', { class: 'small mute', style: 'margin-top:10px;line-height:1.6' }, '"Separates" shows whether students who do well here also do well in their other tests (1 = always, 0 = no link). Flags: average above ' + d.rules.too_easy_avg_pct + '% (too easy) or below ' + d.rules.too_hard_avg_pct + '% (too hard), spread under ' + d.rules.low_spread_std_dev + ' points, separation under ' + d.rules.weak_discrimination + ', ' + d.rules.many_zeros_pct + '% zeros, ' + d.rules.high_absence_pct + '% absent.'));
}
async function insightClasses() {
  const d = await api('GET', '/admin/insights/classes?days=' + INS.days);
  if (!d.classes.length) return h('div', { class: 'card' }, emptyState('school', 'No classes with approved tests or weekly reports in this period yet.'));
  return d.classes.map((c) => {
    const e = c.engagement;
    return h('div', { class: 'card', 'data-class': c.class }, h('div', { class: 'row sp', style: 'flex-wrap:wrap;gap:8px' }, h('h3', { style: 'margin:0' }, c.class), h('span', { class: 'small mute', style: 'font-weight:700' }, 'Average ' + nn(c.avg_pct, '%'))),
      h('div', { class: 'tiles2', style: 'margin:12px 0' },
        statCard('report', nn(e.seen_pct, '%'), 'Parents who opened the weekly report', e.reports_sent ? e.reports_seen + ' of ' + e.reports_sent + ' reports' + (e.delta_pct != null ? ' · ' + sg(e.delta_pct) + ' pts vs before' : '') : 'No weekly report sent in this period'),
        statCard('users', e.parents_signed_in_30d + ' of ' + e.students, 'Families signed in, last 30 days', e.students_never_seen + ' have not opened any report')),
      c.subjects.length === 0 ? h('div', { class: 'small mute' }, 'No approved marks in this period.') : h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Subject', 'Average', 'Vs class average', 'Vs students\' other subjects', 'Gap between sections', 'Change', 'Teachers'].map((x) => h('th', {}, x)))),
        h('tbody', {}, c.subjects.map((s) => h('tr', {}, h('td', {}, h('b', {}, s.subject)), h('td', {}, nn(s.avg_pct, '%')), h('td', {}, sg(s.vs_class_pct)), h('td', {}, sg(s.value_add_pts), h('div', {}, vBadge(s.verdict))), h('td', {}, nn(s.section_gap_pts)), h('td', {}, sg(s.delta_pct)), h('td', {}, s.teachers.join(', ') || '—')))))));
  });
}
// ---------- API keys: other school systems read approved marks with these ----------
async function pgAdminApi() {
  const d = await api('GET', '/admin/api-keys');
  const base = location.origin;
  const shown = h('div'), list = h('div');
  const reload = () => api('GET', '/admin/api-keys').then((x) => draw(x.keys));
  const name = h('input', { id: 'key-name', placeholder: 'e.g. School app', style: 'min-width:220px' });
  const classes = h('input', { id: 'key-classes', placeholder: 'All classes (or e.g. Grade 8, Grade 9)', style: 'flex:1;min-width:220px' });
  const rate = h('input', { id: 'key-rate', type: 'number', min: 10, max: 6000, value: 120, title: 'Calls per minute', style: 'width:110px' });
  const sel = new Set(d.scopes);
  const help = { 'marks:read': 'marks and test lists', 'analytics:read': 'summaries, ranks, comparisons', 'students:read': 'student list', 'pii:read': 'names and parent mobile numbers', 'links:create': 'one-click parent links' };
  const chips = h('div', { class: 'chips', style: 'margin-top:8px' });
  const drawChips = () => fill(chips, d.scopes.map((s) => h('button', { type: 'button', class: 'chip' + (sel.has(s) ? ' on' : ''), title: help[s], onclick: () => { sel.has(s) ? sel.delete(s) : sel.add(s); drawChips(); } }, s)));
  drawChips();
  const create = async (e) => {
    e.target.disabled = true;
    try {
      const r = await api('POST', '/admin/api-keys', { name: name.value, scopes: [...sel], rate_per_min: +rate.value || 120, classes: classes.value.split(',').map((c) => c.trim()).filter(Boolean) });
      fill(shown, h('div', { class: 'banner ok', id: 'new-key' }, h('b', {}, 'Copy this key now. It is shown only once.'), h('div', { style: 'margin:8px 0' }, h('code', { id: 'new-key-text', style: 'word-break:break-all;font-size:.95rem' }, r.key)),
        h('button', { class: 'btn sm', onclick: () => { navigator.clipboard && navigator.clipboard.writeText(r.key); toast('Key copied'); } }, 'Copy key')));
      name.value = ''; await reload();
    } catch (x) { toast(x.message, true); }
    e.target.disabled = false;
  };
  const draw = (keys) => fill(list, keys.length === 0 ? emptyState('layers', 'No keys yet. Create one for the school app above.') : h('div', { class: 'tscroll' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ['Name', 'Key', 'Can read', 'Classes', 'Rate', 'Last used', 'Calls (24h)', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, keys.map((k) => h('tr', { class: k.revoked_at ? 'mute' : '' }, h('td', {}, h('b', {}, k.name), h('div', { class: 'small mute' }, 'by ' + k.created_by)), h('td', {}, h('code', {}, k.prefix + '…')),
      h('td', {}, k.scopes.join(', ')), h('td', {}, k.classes.length ? k.classes.join(', ') : 'All'),
      h('td', {}, k.rate_per_min + '/min', !k.revoked_at && [' ', h('button', { class: 'btn sm quiet', onclick: async () => { const v = prompt('Calls per minute for "' + k.name + '" (10 to 6000)', k.rate_per_min); if (v === null) return; try { await api('PUT', '/admin/api-keys/' + k.id, { rate_per_min: +v }); toast('Rate limit changed'); reload(); } catch (x) { toast(x.message, true); } } }, 'Change')]), h('td', {}, k.last_used_at ? fmtTs(k.last_used_at) : 'never'),
      h('td', {}, k.calls_24h + (k.errors_24h ? ' (' + k.errors_24h + ' errors)' : '')),
      h('td', {}, k.revoked_at ? h('span', { class: 'badge s-attn' }, 'revoked') : h('button', { class: 'btn sm ghost', onclick: async () => { if (!(await ask('Revoke "' + k.name + '"?', 'Anything using this key stops working at once. This cannot be undone.', 'Revoke'))) return; try { await api('POST', '/admin/api-keys/' + k.id + '/revoke', {}); toast('Key revoked'); reload(); } catch (x) { toast(x.message, true); } } }, 'Revoke'))))))));
  draw(d.keys);
  shellMount({ title: 'API keys', sub: 'Let another school system read approved marks', content: [
    h('div', { class: 'card' }, h('h3', {}, 'New key'), h('div', { class: 'small mute', style: 'margin-bottom:10px' }, 'Keys can only be made here. Only approved tests are ever shared; drafts are not.'),
      h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, name, classes, h('label', { class: 'small mute' }, 'Calls a minute ', rate)), chips,
      h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn', id: 'key-create', onclick: create }, 'Create key')), shown),
    h('div', { class: 'card' }, h('h3', {}, 'Keys'), list),
    h('div', { class: 'card' }, h('h3', {}, 'How to call it'),
      h('pre', { class: 'small', style: 'white-space:pre-wrap;margin:0' }, 'curl -H "Authorization: Bearer <key>" \\\n  "' + base + '/v1/students/ADM2020001/summary?days=7"\n\n' +
        'GET /v1/students/{admission_no}/marks         every approved mark\nGET /v1/students/{admission_no}/summary       averages, rank in class, previous-period comparison\n' +
        'GET /v1/classes/{class}/summary               add include=students; section= to narrow\nGET /v1/school/summary                         add include=teachers,matrix\n' +
        'GET /v1/exams?approved_since=<time>           what was approved since your last visit\nGET /v1/students                             roster with parent contacts\nPOST /v1/links {"admission_no":"…"}           one-click parent link\n\n' +
        'Filters: days= or from=&to=, subject=, category=, section=, fields=, include=, limit=, cursor=, format=csv, compare=none')),
  ] });
}
async function pgAdminSync() {
  const o = S.counts; let last = o.last_master_result;
  try { const j = JSON.parse(last); last = j.students_seen + ' students in ' + j.groups + ' groups (' + j.students_added + ' new, ' + j.students_updated + ' updated, ' + j.students_retired + ' retired), ' + j.courses + ' courses, ' + j.duration_ms + ' ms'; } catch (_) {}
  const d = await api('GET', '/admin/exams?status=');
  const bad = d.exams.filter((r) => r.sync.state === 'red');
  const btn = h('button', { class: 'btn', onclick: (e) => runMasterSync(e.target) }, 'Sync roster now');
  const recovery = h('div');
  shellMount({ title: 'Frappe sync', sub: 'Roster pull and marks push', content: [
    h('div', { class: 'card' }, h('h3', {}, 'Master roster'), !o.frappe_configured && h('div', { class: 'banner bad' }, 'Frappe is not configured (FRAPPE_URL / FRAPPE_API_KEY / FRAPPE_API_SECRET). Marks are safe here and sync once it is.'),
      h('p', { class: 'mute' }, 'Pulls every 7 days. Last sync: ', h('b', {}, o.last_master_sync ? fmtTs(o.last_master_sync) : 'never'), h('br'), last), btn),
    dbCard(o), recovery,
    h('div', { class: 'card' }, h('h3', {}, 'What the dots mean'), h('div', { class: 'row', style: 'gap:18px' }, ['green', 'yellow', 'red'].map((k) => h('span', { class: 'small', style: 'font-weight:700' }, syncDot({ state: k }), ' ' + SYNC[k])))),
    h('div', { class: 'card' }, h('h3', {}, 'Needs attention (' + bad.length + ')'), bad.length === 0 ? emptyState('check', 'Everything is syncing normally.') : bad.map((r) => h('div', { class: 'li' }, testName(r.exam, r.sync.last_error || 'queued'), stBadge(r.exam, r.sync)))),
  ] });
  drawRecovery(recovery);
}
// dbCard: where UpMark's own data lives, its backups, and whether a deploy would wipe it.
function dbCard(o) {
  const b = o.backup || {};
  const refresh = async () => { S.counts = await api('GET', '/admin/overview'); render(); };
  const now = h('button', { class: 'btn', id: 'backup-now', onclick: async (e) => {
    e.target.disabled = true;
    try { const r = await api('POST', '/admin/backup'); toast('Backed up on the server' + (r.sis ? ', in the SIS' : '') + (r.drive ? ' and in Google Drive' : '')); await refresh(); }
    catch (x) { const d = x.data || {}; toast(d.error || d.drive_error ? 'Backup saved here, but: ' + [d.error, d.drive_error].filter(Boolean).join(' ') : x.message, true); await refresh(); }
  } }, 'Back up now');
  const dl = h('button', { class: 'btn ghost', onclick: async () => {
    const res = await fetch('/api/admin/backup/download', { headers: { 'X-Requested-With': 'rea' }, credentials: 'same-origin' });
    if (!res.ok) return toast('Download failed', true);
    const url = URL.createObjectURL(await res.blob()), a = h('a', { href: url, download: 'upmark-backup-' + todayStr() + '.db.gz' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  } }, 'Download a copy');
  return h('div', { class: 'card', id: 'dbcard' }, h('h3', {}, 'UpMark database'), storageBanner(),
    b.restored_from && h('div', { class: 'banner info' }, 'Restored automatically from the SIS backup ', h('b', {}, b.restored_from), ' on ', fmtTs(b.restored_at), '.'),
    b.error && h('div', { class: 'banner bad' }, 'Last backup had a problem: ' + b.error),
    h('p', { class: 'mute', style: 'margin:0 0 10px;line-height:1.6' },
      'Started on ', h('b', {}, o.db_created_at ? fmtTs(o.db_created_at) : 'unknown'), '. ', o.storage && o.storage.ok ? o.storage.detail.replace(/\.?$/, '.') : '', h('br'),
      'Last backup: ', h('b', {}, b.last ? fmtTs(b.last) : 'not yet'), b.local_count ? ' · ' + b.local_count + ' kept on the server' : '',
      b.sis ? [' · in the SIS: ', h('b', {}, b.last_sis ? fmtTs(b.last_sis) : 'not yet')] : ' · the SIS is not connected', h('br'),
      'Backed up every hour when something changes, and once a day to Google Drive. If the database is ever lost, UpMark restores the newest SIS copy on its own when it starts.'),
    h('div', { class: 'row', style: 'gap:10px' }, now, dl), driveBox(b, refresh), backupLog());
}
// The daily copy goes to a Google Apps Script upload link that saves it to Drive.
function driveBox(b, refresh) {
  const inp = h('input', { placeholder: 'https://script.google.com/macros/s/…/exec', id: 'drive-url', style: 'flex:1;min-width:240px' });
  const save = (url) => async (e) => { e.target.disabled = true; try { await api('PUT', '/admin/backup/drive', { url }); toast(url ? 'Daily Google Drive backup is on' : 'Google Drive backup turned off'); await refresh(); } catch (x) { toast(x.message, true); e.target.disabled = false; } };
  return h('div', { style: 'margin-top:16px;padding-top:14px;border-top:1px solid var(--line)' }, h('b', {}, 'Daily copy to Google Drive'),
    b.drive_error && h('div', { class: 'banner bad', style: 'margin-top:8px' }, 'Last Google Drive upload failed: ' + b.drive_error),
    b.drive
      ? h('div', { class: 'row sp', style: 'margin-top:6px;gap:10px' }, h('div', { class: 'small mute' }, 'Sent to ', h('code', {}, b.drive_link), h('br'), 'Last copy: ', h('b', {}, b.last_drive ? fmtTs(b.last_drive) : 'not yet'), ' · the next one goes within a day of it'),
          h('button', { class: 'btn sm ghost', onclick: save('') }, 'Turn off'))
      : h('div', { style: 'margin-top:6px' }, h('div', { class: 'small mute', style: 'margin-bottom:8px' }, 'Paste the Apps Script web app link. Once a day UpMark sends it the latest backup.'),
          h('div', { class: 'row', style: 'gap:10px' }, inp, h('button', { class: 'btn sm', onclick: (e) => save(inp.value)(e) }, 'Save link'))));
}
// Every backup UpMark made, newest first, and where each copy went.
function backupLog() {
  const box = h('div', { id: 'backup-log', style: 'margin-top:16px;padding-top:14px;border-top:1px solid var(--line)' }, h('b', {}, 'Backup history'));
  api('GET', '/admin/backup/log').then((d) => {
    if (!d.backups.length) return box.append(h('div', { class: 'small mute', style: 'margin-top:6px' }, 'No backups yet.'));
    const kb = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    const where = (r) => [r.server && 'server', r.sis && 'SIS', r.drive && 'Google Drive'].filter(Boolean).join(' · ') || 'nowhere';
    box.append(h('div', { class: 'tscroll', style: 'margin-top:8px' }, h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Saved to'), h('th', {}, 'Size'), h('th', {}, ''))),
      h('tbody', {}, d.backups.map((r) => h('tr', {}, h('td', {}, fmtTs(r.at), r.manual && h('span', { class: 'small mute' }, ' · by hand')), h('td', {}, where(r)), h('td', {}, kb(r.bytes)),
        h('td', {}, r.problem ? h('span', { class: 'badge s-attn', title: r.problem }, 'problem') : h('span', { class: 'badge s-done' }, 'ok'))))))));
  }).catch(() => {});
  return box;
}
// drawRecovery lists older databases copied into <data>/recovered and merges one on request.
const pl = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
async function drawRecovery(box) {
  let d; try { d = await api('GET', '/admin/recovery'); } catch (_) { return; }
  if (!d.files.length) return;
  fill(box, h('div', { class: 'card', id: 'recovery' }, h('h3', {}, 'Recover older data'),
    h('p', { class: 'mute', style: 'margin-top:0' }, 'Earlier UpMark databases found in ', h('code', {}, d.folder), '. Importing adds what is missing here: teachers, tests with their marks and history, corrections and reports. Nothing already here is changed.'),
    d.files.map((f) => h('div', { class: 'li' },
      h('div', { class: 'grow' }, h('b', {}, f.file), h('div', { class: 'small mute' }, f.error ? 'Could not open: ' + f.error :
        pl(f.teachers, 'teacher') + ' · ' + pl(f.tests, 'test') + ' · ' + pl(f.marks, 'mark') + (f.last ? ' · last change ' + fmtTs(f.last) : ''))),
      f.imported ? h('span', { class: 'small mute' }, 'Imported ' + fmtTs(f.imported)) :
        !f.error && h('button', { class: 'btn sm', onclick: async (e) => {
          if (!(await ask('Import ' + f.file + '?', 'Adds ' + pl(f.teachers, 'teacher') + ' and ' + pl(f.tests, 'test') + ' where they are missing. Tests that already exist here are skipped.', 'Import'))) return;
          e.target.disabled = true;
          try {
            const r = await api('POST', '/admin/recovery/import', { file: f.file });
            toast('Recovered ' + pl(r.Teachers, 'teacher') + ', ' + pl(r.Tests, 'test') + ' (' + pl(r.Marks, 'mark') + ')' + (r.TestsSkipped ? ', ' + r.TestsSkipped + ' already here' : ''));
            S.counts = await api('GET', '/admin/overview'); render();
          } catch (x) { toast(x.message, true); e.target.disabled = false; }
        } }, 'Import')))));
}

// ---------- merits & demerits (the SIS keeps the record; UpMark gives, shows and syncs) ----------
// Points are always positive: the category's type decides merit (olive) or demerit (pink), as in the SIS.
const CS = { group: null };
const signed = (n) => (n > 0 ? '+' + n : String(n));
const ptChip = (e) => h('span', { class: 'pt ' + (e.point_type === 'Merit' ? 'm' : 'd') }, (e.point_type === 'Merit' ? '+' : '−') + e.points);
const conductSync = (e) => syncDot({ state: e.state === 'synced' ? 'green' : e.error ? 'red' : 'yellow', last_error: e.error });
function conductEntry(e, canDelete, after) {
  return h('div', { class: 'li ce' },
    h('span', { class: 'ce-ic ' + (e.point_type === 'Merit' ? 'm' : 'd') }, icon(e.point_type === 'Merit' ? 'star' : 'alert')),
    h('div', { class: 'grow' }, h('div', {}, h('b', {}, e.student || 'Student'), ' · ', e.category, ' ', ptChip(e)),
      h('div', { class: 'small mute' }, [fmtDate(e.date), e.awarded_by && 'by ' + e.awarded_by, e.remarks].filter(Boolean).join(' · '))),
    conductSync(e),
    canDelete && h('button', { class: 'btn sm quiet', onclick: async () => {
      if (!(await ask('Delete this entry?', (e.student || 'Student') + ': ' + e.category + ' ' + (e.point_type === 'Merit' ? '+' : '−') + e.points + '. It is removed from the SIS as well.', 'Delete', { danger: true }))) return;
      try { await api('DELETE', '/conduct/' + e.id); toast('Entry deleted'); after(); } catch (x) { toast(x.message, true); }
    } }, 'Delete'));
}
// awardSheet gives points to one or more students of a section. pre: ids ticked at the start; type: 'Merit' | 'Demerit'.
async function awardSheet(students, pre, type, done) {
  let cats;
  try { cats = (await api('GET', '/conduct/categories')).categories; } catch (x) { return toast(x.message, true); }
  const elig = students.filter((s) => s.in_sis !== false);
  const sel = new Set(pre || []);
  let kind = type || 'Merit', cat = null, pts = 0, date = todayStr();
  const body = h('div'), err = h('div', { class: 'err-msg' });
  const remarks = h('textarea', { rows: 2, maxLength: 500, placeholder: 'What happened? e.g. inter-house football winners' });
  const okBtn = h('button', { class: 'btn grow', id: 'award' });
  const label = () => {
    const n = sel.size;
    okBtn.disabled = !cat || !n || !(pts > 0);
    okBtn.textContent = cat && n ? 'Give ' + pts + ' ' + kind.toLowerCase() + ' point' + (pts === 1 ? '' : 's') + ' to ' + (n === 1 ? students.find((s) => sel.has(s.id)).name : n + ' students') : 'Pick a category and students';
  };
  const draw = () => {
    const list = cats.filter((c) => c.point_type === kind);
    const ptsIn = h('input', { type: 'number', min: 1, max: 100, inputmode: 'numeric', value: pts || '', style: 'max-width:120px', 'aria-label': 'Points', oninput: (e) => { pts = parseInt(e.target.value, 10) || 0; label(); } });
    const boxes = elig.map((s) => h('label', { class: 'pick' + (sel.has(s.id) ? ' on' : '') },
      h('input', { type: 'checkbox', checked: sel.has(s.id), onchange: (e) => { e.target.checked ? sel.add(s.id) : sel.delete(s.id); e.target.parentNode.classList.toggle('on', e.target.checked); allBtn.textContent = sel.size === elig.length ? 'Clear all' : 'Select all'; count.textContent = 'Students (' + sel.size + ')'; label(); } }),
      h('span', { class: 'r' }, s.roll_no), h('span', { class: 'grow' }, s.name)));
    const count = h('label', { class: 'f' }, 'Students (' + sel.size + ')');
    const allBtn = h('button', { class: 'btn sm quiet', type: 'button', onclick: () => { if (sel.size === elig.length) sel.clear(); else elig.forEach((s) => sel.add(s.id)); draw(); } }, sel.size === elig.length ? 'Clear all' : 'Select all');
    fill(body,
      h('div', { class: 'seg kind' }, ['Merit', 'Demerit'].map((k) => h('button', { type: 'button', class: (kind === k ? 'on ' : '') + (k === 'Merit' ? 'm' : 'd'), onclick: () => { if (kind !== k) { kind = k; cat = null; pts = 0; draw(); } } }, k))),
      h('label', { class: 'f' }, 'Category'),
      h('div', { class: 'pills', style: 'margin-top:0' }, list.map((c) => h('button', { type: 'button', class: 'pill sm' + (cat === c.name ? ' on' : ''), title: c.description, onclick: () => { cat = c.name; pts = c.default_points; draw(); } }, c.name, h('span', { class: 'small', style: 'margin-left:6px;opacity:.65' }, c.default_points)))),
      h('label', { class: 'f' }, 'Points'), h('div', { class: 'row' }, ptsIn, h('span', { class: 'small mute' }, cat ? 'Default for ' + cat + '. Change it if you need to.' : 'Filled in from the category.')),
      h('div', { class: 'row sp' }, count, allBtn),
      h('div', { class: 'picks' }, boxes),
      h('label', { class: 'f' }, 'Date'), h('input', { type: 'date', value: date, max: todayStr(), style: 'max-width:200px', onchange: (e) => (date = e.target.value) }),
      h('label', { class: 'f' }, 'Remarks (optional)'), remarks, err);
    label();
  };
  okBtn.onclick = async () => {
    err.textContent = ''; okBtn.disabled = true;
    try {
      const r = await api('POST', '/conduct', { student_ids: [...sel], category: cat, points: pts, date, remarks: remarks.value });
      ov.close();
      if (r.point_type === 'Merit') celebrate(r.points, 'merit point' + (r.points === 1 ? '' : 's') + (r.created > 1 ? ' each for ' + r.created + ' students' : ''));
      toast((r.point_type === 'Merit' ? 'Merit' : 'Demerit') + ' recorded for ' + r.created + ' student' + (r.created === 1 ? '' : 's') + '. It goes to the SIS now.');
      done && done();
    } catch (x) { err.textContent = x.offline ? 'Giving points needs a connection. Try again when you are back online.' : x.message; label(); }
  };
  draw();
  const ov = overlay([h('h2', {}, 'Give points'), h('p', { class: 'mute small', style: 'margin-top:4px' }, 'Saved in the SIS as a Student Conduct Point. Only the admin can delete an entry.'), body,
    h('div', { class: 'row', style: 'margin-top:14px' }, okBtn, h('button', { class: 'btn ghost', onclick: () => ov.close() }, 'Cancel'))]);
}
async function pgConduct() {
  const admin = isAdmin();
  const scope = await api('GET', '/scope');
  const groups = scope.groups;
  if (!CS.group || !groups.find((g) => g.class_name === CS.group.class_name && g.section === CS.group.section)) CS.group = admin ? null : groups[0] || null;
  const school = admin ? await api('GET', '/admin/conduct') : null;
  const out = h('div');
  const pick = h('select', { 'aria-label': 'Section', style: 'width:auto', onchange: () => { CS.group = groups[+pick.value] || null; render(); } },
    admin && h('option', { value: '' }, 'Whole school'), groups.map((g, i) => h('option', { value: i, selected: CS.group && g.class_name === CS.group.class_name && g.section === CS.group.section }, g.label)));
  const giveBtn = CS.group && h('button', { class: 'cta', id: 'give' }, icon('star'), h('span', { class: 'lbl' }, 'Give points'));
  shellMount({ title: 'Merits & demerits', sub: 'Conduct points, kept in the SIS', cta: giveBtn,
    content: groups.length === 0 ? h('div', { class: 'card' }, emptyState('school', 'No classes are assigned to you yet. Ask the administrator.')) : [h('div', { class: 'row', style: 'margin-bottom:14px' }, pick), out] });
  if (!CS.group) return drawSchool(out, school);
  const d = await api('GET', '/conduct?class_name=' + encodeURIComponent(CS.group.class_name) + '&section=' + encodeURIComponent(CS.group.section));
  const again = () => render();
  giveBtn.onclick = () => awardSheet(d.students, [], 'Merit', again);
  const t = d.totals;
  fill(out,
    h('div', { class: 'stats' }, statCard('', t.merit, 'Merit points', CS.group.label + (d.academic_year ? ' · ' + d.academic_year : ' this year'), 't-olive'), statCard('', t.demerit, 'Demerit points', t.entries + ' entries in all', t.demerit ? 't-pink' : ''), statCard('', signed(t.net), 'Net', 'merit minus demerit')),
    h('div', { class: 'cols' },
      h('div', {}, h('div', { class: 'card' }, h('div', { class: 'row sp' }, h('h3', { style: 'margin:0' }, 'Students'), h('span', { class: 'small mute' }, 'Tap + or − to give points')),
        h('div', { class: 'tscroll' }, h('table', { class: 'tbl', id: 'ctbl' }, h('thead', {}, h('tr', {}, ['Roll', 'Student', 'Merit', 'Demerit', 'Net', ''].map((x, i) => h('th', { class: i === 0 || i === 2 || i === 3 ? 'cx' : '' }, x)))),
          h('tbody', {}, d.students.map((s) => h('tr', {}, h('td', { class: 'num cx' }, s.roll_no), h('td', {}, h('b', {}, s.name), !s.in_sis && h('div', { class: 'small mute' }, 'Not in the SIS yet'),
              h('div', { class: 'small mute cm' }, 'Roll ' + s.roll_no + ' · ', h('span', { class: 'pm' }, '+' + s.merit), ' / ', h('span', { class: 'pd' }, '−' + s.demerit))),
            h('td', { class: 'num pm cx' }, s.merit ? '+' + s.merit : '–'), h('td', { class: 'num pd cx' }, s.demerit ? '−' + s.demerit : '–'), h('td', { class: 'num' }, h('b', {}, s.entries ? signed(s.net) : '–')),
            h('td', {}, s.in_sis && h('div', { class: 'row', style: 'flex-wrap:nowrap;gap:6px;justify-content:flex-end' },
              h('button', { class: 'pm-btn m', 'aria-label': 'Merit for ' + s.name, onclick: () => awardSheet(d.students, [s.id], 'Merit', again) }, '+'),
              h('button', { class: 'pm-btn d', 'aria-label': 'Demerit for ' + s.name, onclick: () => awardSheet(d.students, [s.id], 'Demerit', again) }, '−')))))))))),
      h('div', {}, h('div', { class: 'card' }, h('h3', {}, 'Latest entries'), d.recent.length ? d.recent.slice(0, 25).map((e) => conductEntry(e, d.can_delete, again)) : emptyState('star', 'No points yet this year. Give the first merit with the button above.')))));
}
function drawSchool(out, s) {
  const t = s.totals, again = () => render();
  const person = (p, key) => h('div', { class: 'li' }, h('div', { class: 'grow' }, h('b', {}, p.name), h('div', { class: 'small mute' }, p.class + ' · +' + p.merit + ' / −' + p.demerit)), h('b', { class: key === 'd' ? 'pd' : 'pm' }, key === 'd' ? '−' + p.demerit : signed(p.net)));
  fill(out,
    !s.frappe_configured && h('div', { class: 'banner warn' }, 'The SIS is not connected. Points are kept here and sent once it is.'),
    s.pending_sync > 0 && h('div', { class: 'banner wait' }, s.pending_sync + ' entr' + (s.pending_sync === 1 ? 'y is' : 'ies are') + ' waiting to reach the SIS.'),
    h('div', { class: 'stats' }, statCard('', t.merit, 'Merit points', 'whole school this year', 't-olive'), statCard('', t.demerit, 'Demerit points', t.entries + ' entries in all', t.demerit ? 't-pink' : ''), statCard('', signed(t.net), 'Net', s.sections.length + ' section' + (s.sections.length === 1 ? '' : 's') + ' with points')),
    h('div', { class: 'cols' },
      h('div', {},
        h('div', { class: 'card' }, h('h3', {}, 'By section'), s.sections.length === 0 ? emptyState('star', 'No points yet this year. Pick a section above to give the first one.') :
          h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Section', 'Merit', 'Demerit', 'Net', 'Entries'].map((x) => h('th', {}, x)))),
            h('tbody', {}, s.sections.map((x) => h('tr', { class: 'click', onclick: () => { CS.group = { class_name: x.class_name, section: x.section }; render(); } }, h('td', {}, h('b', {}, x.label)), h('td', { class: 'num pm' }, '+' + x.merit), h('td', { class: 'num pd' }, '−' + x.demerit), h('td', { class: 'num' }, h('b', {}, signed(x.net))), h('td', { class: 'num' }, x.entries))))))),
        h('div', { class: 'card' }, h('h3', {}, 'Latest entries'), s.recent.length ? s.recent.map((e) => conductEntry(e, true, again)) : emptyState('star', 'Nothing yet.'))),
      h('div', {},
        h('div', { class: 'card' }, h('h3', {}, 'Top of the school'), s.top.length ? s.top.map((p) => person(p, 'm')) : emptyState('star', 'Leaders show up once merits are given.')),
        h('div', { class: 'card' }, h('h3', {}, 'Most demerits'), s.watch.length ? s.watch.map((p) => person(p, 'd')) : emptyState('check', 'No demerits this year.')))));
}

// ---------- staff: per-student weekly report (screen + print) ----------
const R = { sel: null, sid: '', period: 'week', from: '', to: '' };
const PERIODS = [['week', 'Last 7 days', 'Weekly Progress Report'], ['month', 'Last 30 days', 'Progress Report'], ['quarter', 'Quarterly (last 3 months)', 'Quarterly Progress Report'],
  ['half', 'Half-yearly (last 6 months)', 'Half-Yearly Progress Report'], ['year', 'Full year (last 12 months)', 'Annual Progress Report'], ['custom', 'Custom date range…', 'Progress Report']];
const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
// the dates a period covers, ending today; a "3 months" report runs from the same day 3 months ago
function periodRange() {
  if (R.period === 'custom') return { from: R.from || ymd(new Date(Date.now() - 29 * 864e5)), to: R.to || ymd(new Date()) };
  const to = new Date(), from = new Date();
  if (R.period === 'week') from.setDate(from.getDate() - 6);
  else if (R.period === 'month') from.setDate(from.getDate() - 29);
  else { from.setMonth(from.getMonth() - ({ quarter: 3, half: 6, year: 12 }[R.period])); from.setDate(from.getDate() + 1); }
  return { from: ymd(from), to: ymd(to) };
}
const periodTitle = () => PERIODS.find((p) => p[0] === R.period)[2];
const rangeText = (a, b) => fmtDate(a) + (a.slice(0, 4) !== b.slice(0, 4) ? ' ' + a.slice(0, 4) : '') + ' – ' + fmtDate(b) + ' ' + b.slice(0, 4);
// A dropdown of checkboxes: pick one or several, search, select all / clear. Used to choose which classes a page shows.
function multiPick({ label, options, selected, onChange, id }) {
  const btn = h('summary', { class: 'mp-btn', id }), list = h('div', { class: 'mp-list' });
  const search = h('input', { type: 'search', placeholder: 'Search…', 'aria-label': 'Search ' + label.toLowerCase() });
  let t;
  const fire = () => { clearTimeout(t); t = setTimeout(onChange, 250); };
  const text = () => {
    const n = selected.size, names = options.filter((o) => selected.has(o.key)).map((o) => o.label);
    return label + ': ' + (n === 0 ? 'none' : n === options.length && n > 1 ? 'all ' + n : n <= 2 ? names.join(', ') : n + ' selected');
  };
  const draw = () => {
    btn.textContent = text();
    const q = search.value.trim().toLowerCase();
    fill(list, options.filter((o) => !q || o.label.toLowerCase().includes(q)).map((o) => h('label', { class: 'mp-row' },
      h('input', { type: 'checkbox', checked: selected.has(o.key), onchange: (e) => { e.target.checked ? selected.add(o.key) : selected.delete(o.key); btn.textContent = text(); fire(); } }), o.label)));
  };
  search.addEventListener('input', draw);
  draw();
  return h('details', { class: 'mp noprint' }, btn, h('div', { class: 'mp-panel' }, search,
    h('div', { class: 'row', style: 'gap:6px;margin:8px 0' },
      h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { options.forEach((o) => selected.add(o.key)); draw(); fire(); } }, 'Select all'),
      h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { selected.clear(); draw(); fire(); } }, 'Clear')), list));
}
document.addEventListener('click', (e) => document.querySelectorAll('details.mp[open]').forEach((d) => { if (!d.contains(e.target)) d.open = false; }));
const gKey = (g) => g.class_name + '\x00' + g.section;

async function pgReports() {
  const scope = await api('GET', '/scope');
  const groups = scope.groups, valid = new Set(groups.map(gKey));
  R.sel = new Set([...(R.sel || [])].filter((k) => valid.has(k)));
  if (R.sel.size === 0 && groups[0]) R.sel.add(gKey(groups[0])); // start with one class so the page is never a wall of reports
  const out = h('div');
  const clsPick = multiPick({ label: 'Classes', id: 'cls-pick', options: groups.map((g) => ({ key: gKey(g), label: g.label })), selected: R.sel, onChange: () => { R.sid = ''; load(); } });
  const daySel = h('select', { style: 'width:auto', 'aria-label': 'Period', onchange: () => { R.period = daySel.value; if (R.period === 'custom' && !R.from) { const r = periodRange(); R.from = r.from; R.to = r.to; } drawDates(); load(); } }, PERIODS.map(([v, l]) => h('option', { value: v, selected: R.period === v }, l)));
  const fromIn = h('input', { type: 'date', 'aria-label': 'From date', style: 'width:auto', onchange: () => { R.from = fromIn.value; if (R.from && R.to) load(); } });
  const toIn = h('input', { type: 'date', 'aria-label': 'To date', style: 'width:auto', onchange: () => { R.to = toIn.value; if (R.from && R.to) load(); } });
  const dates = h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap;align-items:center' });
  const drawDates = () => { fromIn.value = R.from; toIn.value = R.to; fill(dates, R.period === 'custom' && [h('span', { class: 'small mute' }, 'From'), fromIn, h('span', { class: 'small mute' }, 'to'), toIn]); };
  drawDates();
  const stuSel = h('select', { style: 'width:auto;max-width:100%', 'aria-label': 'Student', onchange: () => { R.sid = stuSel.value; draw(); } }, h('option', { value: '' }, 'All students'));
  const printBtn = h('button', { class: 'btn', onclick: () => window.print() }, 'Print');
  const count = h('div', { class: 'small mute noprint', style: 'margin:-4px 0 10px' });
  shellMount({ title: isAdmin() ? 'Student reports' : 'Weekly reports', sub: 'Parents see these automatically each week; print copies here', content: [
    groups.length === 0 ? h('div', { class: 'card' }, emptyState('school', 'No classes are assigned to you yet. Ask the administrator.')) :
      [h('div', { class: 'row noprint', style: 'margin-bottom:14px;gap:10px;flex-wrap:wrap' }, clsPick, stuSel, daySel, dates, printBtn), count, out]] });
  if (groups.length === 0) return;
  const urlFor = (g) => '/reports/students?class_name=' + encodeURIComponent(g.class_name) + '&section=' + encodeURIComponent(g.section) + '&from=' + periodRange().from + '&to=' + periodRange().to;
  const cache = {};
  let loaded = [];
  const load = async () => {
    const chosen = groups.filter((g) => R.sel.has(gKey(g)));
    if (chosen.length === 0) { loaded = []; fill(stuSel, h('option', { value: '' }, 'All students')); count.textContent = ''; return fill(out, h('div', { class: 'card' }, emptyState('school', 'Pick one or more classes above to see their reports.'))); }
    fill(out, h('div', { class: 'mute', style: 'padding:16px' }, 'Loading…'));
    try {
      loaded = await Promise.all(chosen.map(async (g) => { const u = urlFor(g); cache[u] = cache[u] || api('GET', u); return { g, d: await cache[u] }; }));
    } catch (e) { return fill(out, h('div', { class: 'banner bad' }, e.message)); }
    if (R.sid && !loaded.some((x) => x.d.students.some((s) => String(s.id) === String(R.sid)))) R.sid = '';
    const total = loaded.reduce((n, x) => n + x.d.students.length, 0);
    fill(stuSel, h('option', { value: '' }, 'All students (' + total + ')'), loaded.map(({ g, d }) => h('optgroup', { label: g.label }, d.students.map((x) => h('option', { value: x.id, selected: String(x.id) === String(R.sid) }, (x.roll_no ? x.roll_no + '. ' : '') + x.name)))));
    draw();
  };
  const draw = () => {
    const blocks = [];
    let shown = 0;
    for (const { g, d } of loaded) {
      const list = d.students.filter((x) => !R.sid || String(x.id) === String(R.sid));
      if (list.length === 0) continue;
      const has = list.filter((x) => x.tests + x.absent > 0), none = list.filter((x) => x.tests + x.absent === 0);
      shown += has.length;
      const next = isAdmin() ? h('button', { class: 'btn sm', onclick: () => go('a/approvals') }, 'Open approvals') : h('button', { class: 'btn sm', onclick: () => go('new') }, 'Start a test');
      blocks.push(h('div', { class: 'rclass' },
        loaded.length > 1 && h('h3', { class: 'rclass-h noprint' }, g.label, h('span', { class: 'small mute', style: 'font-weight:600' }, ' · ' + has.length + ' report' + (has.length === 1 ? '' : 's'))),
        has.length === 0 ? h('div', { class: 'card' }, emptyState('report', 'No approved tests for ' + d.class + ' between ' + rangeText(d.from, d.to) + '. Reports fill in once the admin approves a sheet.', next))
          : [none.length > 0 && h('div', { class: 'banner noprint' }, h('b', {}, none.length + ' student' + (none.length > 1 ? 's have' : ' has') + ' no approved tests in this period: '), none.map((x) => x.name).join(', ')), has.map((x) => reportCard(x, d))]));
    }
    count.textContent = shown ? 'Showing ' + shown + ' report' + (shown === 1 ? '' : 's') + ' from ' + loaded.length + ' class' + (loaded.length === 1 ? '' : 'es') : '';
    fill(out, blocks.length ? blocks : h('div', { class: 'card' }, emptyState('student', 'No students match.')));
  };
  await load();
}
const conductSum = (c) => c && c.entries ? h('div', {}, h('small', {}, 'Conduct (year)'), h('b', {}, h('span', { class: 'pm' }, '+' + c.merit), ' / ', h('span', { class: 'pd' }, '−' + c.demerit), ' = ' + signed(c.net))) : null;
const perfTagJS = (p) => (p < 40 ? 'below' : p >= 75 ? 'excellent' : 'average');
function reportCard(x, d) {
  const tag = (t) => t ? h('span', { class: 'rtag', style: '--c:' + TAGS[t][1] }, TAGS[t][0]) : h('span', { class: 'mute' }, '-');
  const bars = x.subjects.map((s) => h('div', { class: 'rbar' }, h('div', { class: 'rl' }, s.subject),
    h('div', { class: 'rtrack' }, h('div', { class: 'rfill', style: 'width:' + Math.min(100, s.avg) + '%;background:' + TAGS[s.tag][1] }), h('div', { class: 'rcls', style: 'left:' + Math.min(100, s.class_avg) + '%', title: 'Class average ' + s.class_avg + '%' })),
    h('div', { class: 'rv' }, s.avg + '%')));
  return h('section', { class: 'card rcard' },
    h('div', { class: 'rhead' }, h('div', { class: 'rschool' }, 'GCM CONVENT SCHOOL'), h('div', { class: 'rtitle' }, periodTitle()), h('div', { class: 'rper' }, rangeText(d.from, d.to))),
    h('div', { class: 'rinfo' }, h('div', {}, h('small', {}, 'Student'), h('b', {}, x.name)), h('div', {}, h('small', {}, 'Class'), h('b', {}, d.class)), h('div', {}, h('small', {}, 'Roll no.'), h('b', {}, x.roll_no || '-')), h('div', {}, h('small', {}, 'Admission no.'), h('b', {}, x.admission_no || '-')),
      x.father_name && h('div', {}, h('small', {}, 'Parent / Guardian'), h('b', {}, x.father_name))),
    x.tests + x.absent === 0 ? emptyState('report', 'No approved tests in this period.') : [
      h('div', { class: 'rsum' }, h('div', {}, h('small', {}, 'Overall average'), h('b', { class: 'big' }, x.tests ? x.avg + '%' : '-')), h('div', {}, h('small', {}, 'Performance'), tag(x.tag)), h('div', {}, h('small', {}, 'Tests taken'), h('b', {}, x.tests)), h('div', {}, h('small', {}, 'Absent / exempt'), h('b', {}, x.absent)), conductSum(x.conduct)),
      d.days > 45 && x.trend && x.trend.length > 1 && [h('h4', {}, 'Month-wise average'), h('div', { class: 'rbars' }, x.trend.map((t) => h('div', { class: 'rbar' }, h('div', { class: 'rl' }, new Date(+t.month.slice(0, 4), +t.month.slice(5) - 1, 1).toLocaleDateString(undefined, { month: 'short', year: '2-digit' })),
        h('div', { class: 'rtrack' }, h('div', { class: 'rfill', style: 'width:' + Math.min(100, t.avg) + '%;background:' + TAGS[perfTagJS(t.avg)][1] })), h('div', { class: 'rv' }, t.avg + '%'))))],
      x.subjects.length > 0 && [h('h4', {}, 'Subject-wise average'), h('div', { class: 'rbars' }, bars), h('div', { class: 'small mute' }, 'Coloured bar = student · marker line = class average')],
      h('h4', {}, 'Test details'),
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Date', 'Test', 'Subject', 'Marks', '%', 'Class avg', 'Remark'].map((c) => h('th', {}, c)))),
        h('tbody', {}, x.detail.map((t) => h('tr', {}, h('td', {}, fmtDate(t.date)), h('td', {}, t.test), h('td', {}, t.subject),
          h('td', {}, t.status ? (t.status === 'AB' ? 'Absent' : 'Exempt') : t.score + ' / ' + t.max), h('td', {}, t.status ? '-' : t.pct + '%'), h('td', {}, t.status ? '-' : t.class_avg + '%'), h('td', {}, tag(t.tag)))))))],
    h('div', { class: 'rsign' }, h('div', {}, 'Class Teacher'), h('div', {}, 'Parent / Guardian'), h('div', {}, 'Principal')));
}

// ---------- notes: a teacher picks a student, writes a note, and keeps the record ----------
const NT = { sel: null, sid: '', cat: '', q: '', year: '', adding: { key: '', sid: '', cat: 'General', year: '' } };
async function pgNotes() {
  const scope = await api('GET', '/scope');
  const groups = scope.groups, valid = new Set(groups.map(gKey));
  NT.sel = NT.sel ? new Set([...NT.sel].filter((k) => valid.has(k))) : new Set(groups.map(gKey));
  if (NT.sel.size === 0) groups.forEach((g) => NT.sel.add(gKey(g)));
  if (!valid.has(NT.adding.key)) NT.adding = { key: groups[0] ? gKey(groups[0]) : '', sid: '', cat: 'General' };
  const listBox = h('div');
  if (groups.length === 0) return shellMount({ title: 'Notes', sub: 'Private notes about your students', content: h('div', { class: 'card' }, emptyState('school', 'No classes are assigned to you yet. Ask the administrator.')) });

  // 1. write a note
  const clsSel = h('select', { id: 'note-class', 'aria-label': 'Class', onchange: async () => { NT.adding.key = clsSel.value; NT.adding.sid = ''; await loadRoster(); } }, groups.map((g) => h('option', { value: gKey(g), selected: gKey(g) === NT.adding.key }, g.label)));
  const stuSel = h('select', { id: 'note-student', 'aria-label': 'Student', onchange: () => { NT.adding.sid = stuSel.value; } }, h('option', { value: '' }, 'Choose a student…'));
  const yrSel = h('select', { id: 'note-year', 'aria-label': 'Academic session', title: 'Academic session', onchange: () => { NT.adding.year = yrSel.value; } });
  const catSel = h('select', { id: 'note-cat', 'aria-label': 'Category', onchange: () => { NT.adding.cat = catSel.value; } });
  const text = h('textarea', { id: 'note-text', rows: 4, maxlength: 2000, placeholder: 'Write your note about this student…', style: 'width:100%;resize:vertical' });
  const counter = h('span', { class: 'small mute' }, '0 / 2000');
  text.addEventListener('input', () => { counter.textContent = text.value.length + ' / 2000'; });
  const saveBtn = h('button', { class: 'btn', id: 'note-save', onclick: async () => {
    if (!stuSel.value) return toast('Choose a student first', true);
    if (!text.value.trim()) return toast('Write something in the note', true);
    saveBtn.disabled = true;
    try { await api('POST', '/notes', { student_id: +stuSel.value, category: catSel.value, body: text.value, academic_year: yrSel.value }); text.value = ''; counter.textContent = '0 / 2000'; toast('Note saved'); await loadNotes(); }
    catch (e) { toast(e.message, true); }
    saveBtn.disabled = false;
  } }, 'Save note');
  const loadRoster = async () => {
    const g = groups.find((x) => gKey(x) === NT.adding.key);
    fill(stuSel, h('option', { value: '' }, 'Loading…'));
    try {
      const d = await api('GET', '/roster?class_name=' + encodeURIComponent(g.class_name) + '&section=' + encodeURIComponent(g.section));
      fill(stuSel, h('option', { value: '' }, 'Choose a student… (' + d.students.length + ')'), d.students.map((x) => h('option', { value: x.id, selected: String(x.id) === String(NT.adding.sid) }, (x.roll_no ? x.roll_no + '. ' : '') + x.name)));
    } catch (e) { fill(stuSel, h('option', { value: '' }, e.message)); }
  };

  // 2. the record
  const clsPick = multiPick({ label: 'Classes', id: 'note-filter-classes', options: groups.map((g) => ({ key: gKey(g), label: g.label })), selected: NT.sel, onChange: () => { NT.sid = ''; loadNotes(); } });
  const fStu = h('select', { id: 'note-filter-student', 'aria-label': 'Filter by student', style: 'width:auto;max-width:100%', onchange: () => { NT.sid = fStu.value; loadNotes(); } }, h('option', { value: '' }, 'All students'));
  const fCat = h('select', { id: 'note-filter-cat', 'aria-label': 'Filter by category', style: 'width:auto', onchange: () => { NT.cat = fCat.value; loadNotes(); } }, h('option', { value: '' }, 'All categories'));
  const fYr = h('select', { id: 'note-filter-year', 'aria-label': 'Filter by academic session', style: 'width:auto', onchange: () => { NT.year = fYr.value; loadNotes(); } });
  const fQ = h('input', { type: 'search', id: 'note-search', placeholder: 'Search notes…', 'aria-label': 'Search notes', style: 'width:auto;min-width:180px', value: NT.q });
  let qt; fQ.addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(() => { NT.q = fQ.value; loadNotes(); }, 300); });
  let cats = [];
  const when = (iso) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const noteCard = (n) => {
    const body = h('div', { style: 'white-space:pre-wrap;margin-top:6px;line-height:1.5' }, n.body);
    const card = h('div', { class: 'card note', 'data-id': n.id },
      h('div', { class: 'row sp', style: 'flex-wrap:wrap;gap:6px' }, h('div', {}, h('b', {}, n.student), h('span', { class: 'small mute' }, ' · ' + n.class + (n.roll_no ? ' · roll ' + n.roll_no : ''))), h('div', { class: 'row', style: 'gap:6px' }, n.academic_year && h('span', { class: 'chip', style: 'cursor:default' }, n.academic_year), h('span', { class: 'chip on', style: 'cursor:default' }, n.category))),
      body,
      h('div', { class: 'row sp', style: 'margin-top:10px;flex-wrap:wrap;gap:6px' },
        h('div', { class: 'small mute' }, (isAdmin() && !n.mine ? n.author + ' · ' : '') + when(n.created_at) + (n.edited_at ? ' · edited ' + when(n.edited_at) : '')),
        h('div', { class: 'row', style: 'gap:6px' },
          n.mine && h('button', { class: 'btn sm ghost', onclick: () => edit(n, card, body) }, 'Edit'),
          (n.mine || isAdmin()) && h('button', { class: 'btn sm quiet', onclick: async () => { if (!(await ask('Delete this note?', 'It will no longer show in the list.', 'Delete', { danger: true }))) return; try { await api('DELETE', '/notes/' + n.id); toast('Note deleted'); loadNotes(); } catch (e) { toast(e.message, true); } } }, 'Delete'))));
    return card;
  };
  const edit = (n, card, body) => {
    const ta = h('textarea', { rows: 4, maxlength: 2000, style: 'width:100%;margin-top:6px' }, n.body); ta.value = n.body;
    const cs = h('select', { style: 'width:auto;margin-top:6px' }, cats.map((c) => h('option', { value: c, selected: c === n.category }, c)));
    const row = h('div', { class: 'row', style: 'gap:8px;margin-top:8px' },
      h('button', { class: 'btn sm', onclick: async () => { try { await api('PUT', '/notes/' + n.id, { body: ta.value, category: cs.value }); toast('Note updated'); loadNotes(); } catch (e) { toast(e.message, true); } } }, 'Save'),
      h('button', { class: 'btn sm ghost', onclick: () => loadNotes() }, 'Cancel'));
    body.replaceWith(h('div', {}, cs, ta, row));
  };
  const loadNotes = async () => {
    const qs = new URLSearchParams(); if (NT.sid) qs.set('student_id', NT.sid); if (NT.cat) qs.set('category', NT.cat); if (NT.q) qs.set('q', NT.q); if (NT.year) qs.set('academic_year', NT.year);
    let d;
    try { d = await api('GET', '/notes?' + qs); } catch (e) { return fill(listBox, h('div', { class: 'banner bad' }, e.message)); }
    if (!NT.year) NT.year = d.academic_year; // sessions default to the current one, and stay changeable
    if (!NT.adding.year) NT.adding.year = d.academic_year;
    const yrs = d.academic_years;
    fill(yrSel, yrs.map((y) => h('option', { value: y, selected: y === NT.adding.year }, 'Session ' + y + (y === d.academic_year ? ' (current)' : ''))));
    fill(fYr, yrs.map((y) => h('option', { value: y, selected: y === NT.year }, 'Session ' + y + (y === d.academic_year ? ' (current)' : ''))), h('option', { value: 'all', selected: NT.year === 'all' }, 'All sessions'));
    if (!cats.length) { cats = d.categories; fill(catSel, cats.map((c) => h('option', { value: c, selected: c === NT.adding.cat }, c))); fill(fCat, h('option', { value: '' }, 'All categories'), cats.map((c) => h('option', { value: c, selected: c === NT.cat }, c))); }
    const list = d.notes.filter((n) => NT.sel.has(gKey(n)));
    // the student filter lists everyone in the chosen classes who has a note
    const seen = new Map(); d.notes.filter((n) => NT.sel.has(gKey(n))).forEach((n) => seen.set(n.student_id, n.student + ' (' + n.class + ')'));
    if (!NT.sid) fill(fStu, h('option', { value: '' }, 'All students (' + seen.size + ' with notes)'), [...seen].sort((a, b) => a[1].localeCompare(b[1])).map(([id, l]) => h('option', { value: id }, l)));
    fill(listBox, list.length === 0 ? h('div', { class: 'card' }, emptyState('msg', NT.q || NT.cat || NT.sid ? 'No notes match.' : 'No notes yet. Pick a student above and write the first one.')) : [h('div', { class: 'small mute', style: 'margin:0 2px 8px' }, list.length + ' note' + (list.length === 1 ? '' : 's')), list.map(noteCard)]);
  };

  shellMount({ title: 'Notes', sub: isAdmin() ? 'Notes written by teachers and staff' : 'Private notes about your students. Only you and the administrator can read them.', content: [
    h('div', { class: 'card' }, h('h3', {}, 'Add a note'),
      h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-bottom:10px' }, clsSel, stuSel, catSel, yrSel), text,
      h('div', { class: 'row sp', style: 'margin-top:10px' }, counter, saveBtn)),
    h('div', { class: 'card' }, h('h3', {}, 'Records'), h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;margin-bottom:12px' }, clsPick, fYr, fStu, fCat, fQ), listBox)] });
  await Promise.all([loadRoster(), loadNotes()]);
}
// ---------- parents: sign in with admission no. + last 4 digits, then the weekly report ----------
const PT = {
  en: { school: 'GCM CONVENT SCHOOL', loginT: ["Your child's", 'week.'], loginS: 'Enter the admission number and the last 4 digits of the mobile number the school has for you.', adm: 'Admission number', last4: 'Last 4 digits of mobile', go: 'See the report', help: "Either parent's mobile number works.", staff: 'Teacher / Admin', parent: 'Parent',
    weekOf: 'Week of {d}', soFar: 'This week so far', avgLbl: 'average this week', ahead: 'Ahead of {p}% of class {c} this week', up: '{n} points up on last week', down: '{n} points down on last week', same: 'Same as last week',
    pct: 'CLASS PERCENTILE', pctOf: 'of {n} students', best: 'STRONGEST', focus: 'PRACTISE', bySub: 'By subject', avgKey: '| = class average', trend: 'Term trend', trendKey: 'Class percentile each week', tests: 'Tests this week', ab: 'Absent', ex: 'Exempt',
    tryT: 'ONE THING TO TRY', tryWeak: 'Ten minutes of {s} practice on most evenings this week. {n} scored {p}% against a class average of {c}%.', tryGood: '{n} is at or above the class average in every subject. Ask them to explain one thing they learned this week.',
    seen: "I've seen this", seenDone: 'Seen · thank you', seenNote: 'The school can see that you have read this report.', none: 'No approved tests yet this term. The report appears here once the school approves the first marks.', out: 'Sign out', noTest: 'No marks this week' },
  hi: { school: 'GCM CONVENT SCHOOL', loginT: ['आपके बच्चे का', 'हफ़्ता'], loginS: 'प्रवेश संख्या और स्कूल में दर्ज मोबाइल नंबर के आख़िरी 4 अंक डालें।', adm: 'प्रवेश संख्या', last4: 'मोबाइल के आख़िरी 4 अंक', go: 'रिपोर्ट देखें', help: 'माता या पिता, किसी का भी नंबर चलेगा।', staff: 'शिक्षक / एडमिन', parent: 'अभिभावक',
    weekOf: '{d} से शुरू हफ़्ता', soFar: 'इस हफ़्ते अब तक', avgLbl: 'इस हफ़्ते का औसत', ahead: 'इस हफ़्ते कक्षा {c} के {p}% बच्चों से आगे', up: 'पिछले हफ़्ते से {n} अंक ज़्यादा', down: 'पिछले हफ़्ते से {n} अंक कम', same: 'पिछले हफ़्ते जितना ही',
    pct: 'कक्षा परसेंटाइल', pctOf: '{n} बच्चों में', best: 'सबसे अच्छा', focus: 'अभ्यास करें', bySub: 'विषय अनुसार', avgKey: '| = कक्षा औसत', trend: 'सत्र का रुझान', trendKey: 'हर हफ़्ते का कक्षा परसेंटाइल', tests: 'इस हफ़्ते के टेस्ट', ab: 'अनुपस्थित', ex: 'छूट',
    tryT: 'इस हफ़्ते एक कोशिश', tryWeak: 'इस हफ़्ते ज़्यादातर शाम {s} का दस मिनट अभ्यास करें। {n} के {p}% अंक आए, कक्षा का औसत {c}% है।', tryGood: '{n} हर विषय में कक्षा औसत के बराबर या ऊपर है। उनसे इस हफ़्ते सीखी एक बात समझाने को कहें।',
    seen: 'मैंने देख लिया', seenDone: 'देख लिया · धन्यवाद', seenNote: 'स्कूल देख सकता है कि आपने यह रिपोर्ट पढ़ ली है।', none: 'इस सत्र में अभी कोई स्वीकृत टेस्ट नहीं है। स्कूल के पहले अंक स्वीकृत करते ही रिपोर्ट यहाँ दिखेगी।', out: 'साइन आउट', noTest: 'इस हफ़्ते कोई अंक नहीं' },
  pa: { school: 'GCM CONVENT SCHOOL', loginT: ['ਤੁਹਾਡੇ ਬੱਚੇ ਦਾ', 'ਹਫ਼ਤਾ'], loginS: 'ਦਾਖ਼ਲਾ ਨੰਬਰ ਅਤੇ ਸਕੂਲ ਕੋਲ ਦਰਜ ਮੋਬਾਈਲ ਨੰਬਰ ਦੇ ਆਖ਼ਰੀ 4 ਅੰਕ ਭਰੋ।', adm: 'ਦਾਖ਼ਲਾ ਨੰਬਰ', last4: 'ਮੋਬਾਈਲ ਦੇ ਆਖ਼ਰੀ 4 ਅੰਕ', go: 'ਰਿਪੋਰਟ ਦੇਖੋ', help: 'ਮਾਤਾ ਜਾਂ ਪਿਤਾ, ਕਿਸੇ ਦਾ ਵੀ ਨੰਬਰ ਚੱਲੇਗਾ।', staff: 'ਅਧਿਆਪਕ / ਐਡਮਿਨ', parent: 'ਮਾਪੇ',
    weekOf: '{d} ਤੋਂ ਸ਼ੁਰੂ ਹਫ਼ਤਾ', soFar: 'ਇਸ ਹਫ਼ਤੇ ਹੁਣ ਤੱਕ', avgLbl: 'ਇਸ ਹਫ਼ਤੇ ਦੀ ਔਸਤ', ahead: 'ਇਸ ਹਫ਼ਤੇ ਜਮਾਤ {c} ਦੇ {p}% ਬੱਚਿਆਂ ਤੋਂ ਅੱਗੇ', up: 'ਪਿਛਲੇ ਹਫ਼ਤੇ ਨਾਲੋਂ {n} ਅੰਕ ਵੱਧ', down: 'ਪਿਛਲੇ ਹਫ਼ਤੇ ਨਾਲੋਂ {n} ਅੰਕ ਘੱਟ', same: 'ਪਿਛਲੇ ਹਫ਼ਤੇ ਜਿੰਨਾ ਹੀ',
    pct: 'ਜਮਾਤ ਪਰਸੈਂਟਾਈਲ', pctOf: '{n} ਬੱਚਿਆਂ ਵਿੱਚੋਂ', best: 'ਸਭ ਤੋਂ ਵਧੀਆ', focus: 'ਅਭਿਆਸ ਕਰੋ', bySub: 'ਵਿਸ਼ੇ ਅਨੁਸਾਰ', avgKey: '| = ਜਮਾਤ ਦੀ ਔਸਤ', trend: 'ਸੈਸ਼ਨ ਦਾ ਰੁਝਾਨ', trendKey: 'ਹਰ ਹਫ਼ਤੇ ਦਾ ਜਮਾਤ ਪਰਸੈਂਟਾਈਲ', tests: 'ਇਸ ਹਫ਼ਤੇ ਦੇ ਟੈਸਟ', ab: 'ਗੈਰਹਾਜ਼ਰ', ex: 'ਛੋਟ',
    tryT: 'ਇਸ ਹਫ਼ਤੇ ਇੱਕ ਕੋਸ਼ਿਸ਼', tryWeak: 'ਇਸ ਹਫ਼ਤੇ ਜ਼ਿਆਦਾਤਰ ਸ਼ਾਮਾਂ ਨੂੰ {s} ਦਾ ਦਸ ਮਿੰਟ ਅਭਿਆਸ ਕਰੋ। {n} ਦੇ {p}% ਅੰਕ ਆਏ, ਜਮਾਤ ਦੀ ਔਸਤ {c}% ਹੈ।', tryGood: '{n} ਹਰ ਵਿਸ਼ੇ ਵਿੱਚ ਜਮਾਤ ਦੀ ਔਸਤ ਦੇ ਬਰਾਬਰ ਜਾਂ ਉੱਪਰ ਹੈ। ਉਨ੍ਹਾਂ ਨੂੰ ਇਸ ਹਫ਼ਤੇ ਸਿੱਖੀ ਇੱਕ ਗੱਲ ਸਮਝਾਉਣ ਲਈ ਕਹੋ।',
    seen: 'ਮੈਂ ਦੇਖ ਲਿਆ', seenDone: 'ਦੇਖ ਲਿਆ · ਧੰਨਵਾਦ', seenNote: 'ਸਕੂਲ ਦੇਖ ਸਕਦਾ ਹੈ ਕਿ ਤੁਸੀਂ ਇਹ ਰਿਪੋਰਟ ਪੜ੍ਹ ਲਈ ਹੈ।', none: 'ਇਸ ਸੈਸ਼ਨ ਵਿੱਚ ਹਾਲੇ ਕੋਈ ਮਨਜ਼ੂਰ ਟੈਸਟ ਨਹੀਂ। ਸਕੂਲ ਵੱਲੋਂ ਪਹਿਲੇ ਅੰਕ ਮਨਜ਼ੂਰ ਹੁੰਦੇ ਹੀ ਰਿਪੋਰਟ ਇੱਥੇ ਦਿਖੇਗੀ।', out: 'ਸਾਈਨ ਆਊਟ', noTest: 'ਇਸ ਹਫ਼ਤੇ ਕੋਈ ਅੰਕ ਨਹੀਂ' },
};
const LOCALE = { en: 'en-IN', hi: 'hi-IN', pa: 'pa-IN' };
function pLang() { const s = store.get('rea:lang'); if (PT[s]) return s; const n = (navigator.language || 'en').toLowerCase(); return n.startsWith('hi') ? 'hi' : n.startsWith('pa') ? 'pa' : 'en'; }
const tr = (k, vars) => { let s = PT[pLang()][k] || PT.en[k]; for (const [a, b] of Object.entries(vars || {})) s = s.split('{' + a + '}').join(b); return s; };
const pDate = (s, o) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(LOCALE[pLang()], o || { day: 'numeric', month: 'short' }); };
function langSwitch(onchange) {
  return h('div', { class: 'lang', role: 'group', 'aria-label': 'Language' }, [['en', 'EN'], ['hi', 'हिं'], ['pa', 'ਪੰ']].map(([k, l]) =>
    h('button', { class: pLang() === k ? 'on' : '', 'aria-pressed': String(pLang() === k), onclick: () => { store.set('rea:lang', k); document.documentElement.lang = k; onchange(); } }, l)));
}
const P = { week: '' };
async function viewParent() {
  document.body.className = 'sp-teacher'; document.documentElement.lang = pLang();
  let d;
  try { d = await api('GET', '/parent/report' + (P.week ? '?week=' + P.week : '')); }
  catch (e) { if (e.status === 401) return viewParentLogin(); return mount(h('div', { class: 'pp' }, h('div', { class: 'banner bad' }, e.message))); }
  const st = d.student, first = st.name.split(' ')[0];
  const head = h('div', { class: 'pp-hero' }, shape('flower', 190, TINT, 'right:-60px;top:-50px'),
    h('div', { class: 'row sp', style: 'position:relative' }, h('div', { class: 'eyebrow' }, tr('school')), langSwitch(viewParent)),
    h('div', { style: 'position:relative;margin-top:20px;font-size:.88rem;font-weight:700' }, st.name + ' · ' + st.class + (d.week ? ' · ' + (d.complete ? tr('weekOf', { d: pDate(d.week) }) : tr('soFar')) : '')),
    d.avg != null ? [h('div', { class: 'big' }, Math.round(d.avg) + '%'), h('div', { class: 'sub' }, tr('ahead', { p: d.percentile, c: st.class }) + (d.prev_avg != null ? '. ' + (Math.round(d.avg - d.prev_avg) > 0 ? tr('up', { n: Math.round(d.avg - d.prev_avg) }) : Math.round(d.avg - d.prev_avg) < 0 ? tr('down', { n: Math.round(d.prev_avg - d.avg) }) : tr('same')) + '.' : ''))]
      : h('div', { class: 'sub', style: 'margin-top:14px;padding-bottom:20px' }, d.week ? tr('noTest') : tr('none')));
  const body = [];
  if (d.week) {
    const subs = d.subjects || [];
    const best = subs[0], weak = subs.length > 1 ? subs[subs.length - 1] : null;
    body.push(h('div', { class: 'tiles2', style: 'margin-top:10px' },
      d.percentile != null && h('div', { class: 'tile t-sky', style: 'padding:14px' }, h('div', { class: 'eyebrow' }, tr('pct')), h('div', { class: 'disp', style: 'font-size:2.6rem;margin-top:6px' }, d.percentile), h('div', { class: 'small', style: 'font-weight:700' }, tr('pctOf', { n: d.class_size }))),
      best && h('div', { class: 'tile t-olive', style: 'padding:14px' }, h('div', { class: 'eyebrow' }, tr('best')), h('div', { class: 'disp', style: 'font-size:1.6rem;margin-top:6px' }, best.subject), h('div', { class: 'small', style: 'font-weight:700' }, Math.round(best.pct) + '%')),
      weak && h('div', { class: 'tile t-pink', style: 'padding:14px' }, h('div', { class: 'eyebrow' }, tr('focus')), h('div', { class: 'disp', style: 'font-size:1.6rem;margin-top:6px' }, weak.subject), h('div', { class: 'small', style: 'font-weight:700' }, Math.round(weak.pct) + '%'))));
    if (subs.length) body.push(h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'row sp' }, h('h3', { class: 'disp', style: 'font-size:1.4rem;margin:0' }, tr('bySub')), h('span', { class: 'small mute' }, tr('avgKey'))),
      subs.map((s, i) => h('div', { class: 'sbar', style: 'margin-top:12px' }, h('div', { class: 'row sp', style: 'font-weight:700' }, h('span', {}, s.subject), h('span', {}, Math.round(s.pct) + '%')),
        h('div', { class: 'tr' }, h('div', { class: 'fl', style: 'width:' + Math.min(100, s.pct) + '%;background:var(--dv3)' }), h('div', { class: 'cm', style: 'left:' + Math.min(99, s.class_avg) + '%' }))))));
    const below = subs.filter((s) => s.pct < s.class_avg).sort((a, b) => (a.pct - a.class_avg) - (b.pct - b.class_avg))[0];
    if (subs.length) body.push(h('div', { class: 'tile t-butter', style: 'margin-top:12px;padding:16px' }, h('div', { class: 'eyebrow' }, tr('tryT')),
      h('div', { style: 'font-weight:600;line-height:1.45;margin-top:6px' }, below ? tr('tryWeak', { s: below.subject, n: first, p: Math.round(below.pct), c: Math.round(below.class_avg) }) : tr('tryGood', { n: first }))));
    if ((d.tests || []).length) body.push(h('div', { class: 'card', style: 'margin-top:12px;padding:8px 16px' }, h('div', { class: 'eyebrow', style: 'padding:8px 0' }, tr('tests')),
      d.tests.map((t) => h('div', { class: 'row', style: 'padding:10px 0;border-top:1px solid var(--line);flex-wrap:nowrap' }, h('span', { style: 'width:10px;height:10px;border-radius:50%;flex:none;background:' + (t.status ? 'var(--line)' : 'var(--dv3)') }),
        h('div', { class: 'grow' }, h('b', {}, t.subject), h('span', { class: 'mute' }, ' · ' + t.test), h('div', { class: 'small mute' }, pDate(t.date))),
        h('div', { class: 'disp', style: 'font-size:1.3rem;font-variant-numeric:tabular-nums' }, t.status ? (t.status === 'AB' ? tr('ab') : tr('ex')) : t.score + '/' + t.max)))));
  }
  const weeks = d.weeks.filter((w) => w.percentile != null);
  if (weeks.length > 1) body.push(h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'row sp' }, h('h3', { class: 'disp', style: 'font-size:1.4rem;margin:0' }, tr('trend')), h('span', { class: 'small mute' }, tr('trendKey'))),
    h('div', { class: 'trend' }, weeks.slice(-12).map((w) => h('div', { style: 'cursor:pointer', onclick: () => { P.week = w.week; viewParent(); } }, h('small', { style: 'color:var(--ink)' }, w.percentile), h('div', { class: 'b' + (w.week === d.week ? ' on' : ''), style: 'height:' + Math.max(6, w.percentile) + '%' }), h('small', {}, pDate(w.week, { day: 'numeric', month: 'numeric' })))))));
  if (d.week) {
    const seenBtn = h('button', { class: 'btn block', id: 'seen', style: 'margin-top:14px;min-height:58px;font-size:1.02rem' + (d.seen_at ? ';background:var(--olive);color:#17150F' : ''), onclick: async () => {
      if (d.seen_at) return;
      try { await api('POST', '/parent/seen', { week: d.week }); d.seen_at = new Date().toISOString(); seenBtn.textContent = tr('seenDone'); seenBtn.style.background = 'var(--olive)'; seenBtn.style.color = '#17150F'; } catch (e) { toast(e.message, true); }
    } }, d.seen_at ? tr('seenDone') : tr('seen'));
    body.push(seenBtn, h('div', { class: 'small mute', style: 'text-align:center;margin-top:8px' }, tr('seenNote')));
  }
  body.push(h('div', { class: 'row', style: 'justify-content:center;margin-top:24px' },
    h('button', { class: 'btn ghost sm', onclick: cycleTheme }, icon('moon')),
    h('button', { class: 'btn ghost sm', onclick: async () => { try { await api('POST', '/parent/logout', {}); } catch (_) {} P.week = ''; viewParentLogin(); } }, tr('out'))));
  mount(h('div', { class: 'pp' }, head, body));
}
function viewParentLogin() {
  document.body.className = 'sp-teacher'; document.documentElement.lang = pLang();
  const adm = h('input', { class: 'lg-input', placeholder: 'e.g. ADM20211024', autocomplete: 'off', autocapitalize: 'characters', maxLength: 40, 'aria-label': tr('adm') });
  const l4 = h('input', { class: 'lg-input', placeholder: '• • • •', inputmode: 'numeric', maxLength: 4, autocomplete: 'off', 'aria-label': tr('last4'), style: 'letter-spacing:.4em;text-align:center;font-size:1.4rem' });
  const err = h('div', { class: 'lg-err', role: 'alert' });
  const btn = h('button', { class: 'lg-btn', type: 'submit' }, tr('go'));
  l4.oninput = () => { l4.value = l4.value.replace(/\D/g, '').slice(0, 4); };
  const submit = async (e) => {
    e.preventDefault(); err.textContent = '';
    if (!adm.value.trim() || l4.value.length !== 4) { err.textContent = tr('loginS'); return; }
    btn.disabled = true;
    try { await api('POST', '/parent/login', { admission_no: adm.value, last4: l4.value }); P.week = ''; viewParent(); }
    catch (x) { err.textContent = x.message; btn.disabled = false; }
  };
  const form = h('form', { class: 'lg-form', onsubmit: submit },
    h('div', { class: 'lg-tabs', role: 'tablist' }, h('button', { type: 'button', role: 'tab', onclick: () => { history.replaceState(null, '', location.pathname); S.me ? render() : boot(); } }, tr('staff')), h('button', { type: 'button', class: 'on', role: 'tab', 'aria-selected': 'true' }, tr('parent'))),
    h('div', { class: 'row sp' }, h('span'), langSwitch(viewParentLogin)),
    h('h1', { class: 'disp' }, tr('loginT')[0], h('br'), tr('loginT')[1]), h('p', { class: 'lg-sub' }, tr('loginS')),
    h('label', { class: 'lg-label' }, tr('adm')), adm, h('label', { class: 'lg-label' }, tr('last4')), l4, err, btn, h('p', { class: 'lg-help' }, tr('help')));
  mount(h('div', { class: 'lgn' }, loginHero(), h('div', { class: 'lg-panel' }, form, h('div', { class: 'lg-foot' }, 'GCM Convent School · UpMark'))));
  setTimeout(() => adm.focus(), 0);
}

// ---------- boot ----------
async function boot() {
  if (isParentRoute()) return viewParentEntry();
  try { const me = await cachedGet('/me'); S.me = me.user; S.data = me; render(); syncStashes(); } catch (e) { viewLogin(); }
}
window.addEventListener('beforeunload', () => { if (W && W.dirty && W.dirty.size) stash(); });
if ('serviceWorker' in navigator && location.protocol !== 'file:') window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
boot();


// ---------- teacher: change how a sent-back test's marks are split ----------
function changeSplit() {
  const ex = W.exam;
  const D = { split: ex.split, total: ex.max_total, comps: ex.split ? ex.components.map((c, i) => ({ name: c.name, max: c.max, from: i })) : [{ name: 'Theory', max: 80 }, { name: 'Practical', max: 20 }] };
  const err = h('div', { class: 'err-msg' });
  const body = h('div');
  const sumOf = () => D.comps.reduce((a, c) => a + (c.max || 0), 0);
  const draw = () => fill(body,
    h('div', { class: 'pills', style: 'margin:10px 0' },
      h('button', { class: 'pill' + (!D.split ? ' on' : ''), onclick: () => { D.split = false; draw(); } }, 'One total'),
      h('button', { class: 'pill' + (D.split ? ' on' : ''), onclick: () => { D.split = true; draw(); } }, 'Split into parts')),
    D.split ? h('div', { class: 'card' }, D.comps.map((c, i) => h('div', { class: 'row', style: 'margin:6px 0;flex-wrap:nowrap' },
        h('input', { value: c.name, placeholder: 'Part', maxLength: 60, style: 'flex:2', oninput: (e) => { c.name = e.target.value; } }),
        h('input', { value: num(c.max), placeholder: 'Max', inputmode: 'decimal', style: 'flex:1', oninput: (e) => { c.max = parseFloat(e.target.value) || 0; tot.textContent = 'Total: ' + fmtMark(sumOf()); } }),
        D.comps.length > 1 && h('button', { class: 'btn sm ghost', 'aria-label': 'Remove part', onclick: () => { D.comps.splice(i, 1); draw(); } }, '✕'))),
      h('button', { class: 'btn sm ghost', disabled: D.comps.length >= 8, onclick: () => { D.comps.push({ name: '', max: 5 }); draw(); } }, 'Add part'), tot, D.comps.length === 1 && h('div', { class: 'small mute' }, 'With one part left, the marks become a single total.'))
      : h('input', { inputmode: 'decimal', placeholder: 'Maximum marks, e.g. 25', value: num(D.total), 'aria-label': 'Maximum marks', style: 'max-width:240px', oninput: (e) => { D.total = parseFloat(e.target.value) || 0; } }));
  const tot = h('div', { class: 'small mute', style: 'margin-top:6px' }, 'Total: ' + fmtMark(sumOf()));
  const entered = W.dirty.size || Object.values(W.entries).some((v) => v.status === '' && v.comps.some((c) => c !== ''));
  const ov = overlay([h('h2', {}, 'Change how the marks are split'),
    h('p', { class: 'mute', style: 'line-height:1.5' }, 'Rename a part, change its maximum, add a part or remove one. Marks in the parts you keep stay as they are; removing a part clears only that part\'s marks, and a new part starts empty.'),
    entered && ex.split !== D.split && h('div', { class: 'banner warn' }, 'Going between one total and parts cannot carry the entered marks across, so they would be cleared.'),
    body, err,
    h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn grow', onclick: async () => {
      err.textContent = '';
      try {
        if (W.dirty.size && (await saveDraft(true)) === false) { err.textContent = 'Fix the marks marked red first, then change the split.'; return; }
        let body = { split: D.split, max_total: D.total, components: D.split ? D.comps.map((c) => ({ name: c.name, max: c.max, from: c.from })) : [] };
        if (D.split && D.comps.length === 1) { const c = D.comps[0]; body = { split: false, max_total: c.max, components: [{ name: 'Total Marks', max: c.max, from: c.from }] }; }
        else if (!D.split && !ex.split) body.components = [{ name: 'Total Marks', max: D.total, from: 0 }];
        const r = await api('PUT', '/exams/' + W.id + '/split', body);
        store.set(stashKey(W.id), null); W.dirty.clear();
        ov.close(); toast('Split changed' + (r.marks_kept ? ': ' + r.marks_kept + ' marks kept' : '') + (r.marks_dropped ? ', ' + r.marks_dropped + ' no longer fit and were cleared' : '') + '.'); openExam(W.id, { noPush: true });
      } catch (e) { err.textContent = e.message; }
    } }, 'Save new split'), h('button', { class: 'btn ghost', onclick: () => ov.close() }, 'Cancel'))]);
  draw();
}


// ---------- monthly attendance: teachers enter days present at month end; the report compares with last month ----------
const AT = { group: null, month: null, tab: 'enter' };
const monthLabel = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }); };
const monthList = () => { const out = [], d = new Date(); d.setDate(1); for (let i = 0; i < 12; i++) { out.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')); d.setMonth(d.getMonth() - 1); } return out; };
// early in a month the teacher is finishing the month that just ended
const defaultMonth = () => { const d = new Date(); if (d.getDate() <= 7) d.setMonth(d.getMonth() - 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const attBadge = (tag) => tag ? h('span', { class: 'badge ' + ({ good: 'green', fair: 'yellow', low: 'red' }[tag]) }, { good: 'Good', fair: 'Fair', low: 'Low' }[tag]) : h('span', { class: 'mute' }, '–');
const pctTxt = (v) => (v == null ? '–' : v + '%');
const chg = (v) => v == null ? h('span', { class: 'mute' }, '–') : h('b', { class: v > 0 ? 'pm' : v < 0 ? 'pd' : '' }, v > 0 ? '▲ +' + v : v < 0 ? '▼ ' + v : '= 0');

async function pgAttendance() {
  const admin = isAdmin();
  const scope = await api('GET', '/scope');
  const groups = scope.groups;
  if (!AT.month) AT.month = defaultMonth();
  if (!AT.group || !groups.find((g) => g.class_name === AT.group.class_name && g.section === AT.group.section)) AT.group = admin ? null : groups[0] || null;
  const out = h('div');
  const pick = h('select', { 'aria-label': 'Section', style: 'width:auto', onchange: () => { AT.group = groups[+pick.value] || null; render(); } },
    admin && h('option', { value: '' }, 'Whole school'), groups.map((g, i) => h('option', { value: i, selected: AT.group && g.class_name === AT.group.class_name && g.section === AT.group.section }, g.label)));
  const mon = h('select', { 'aria-label': 'Month', style: 'width:auto', onchange: () => { AT.month = mon.value; render(); } }, monthList().map((m) => h('option', { value: m, selected: m === AT.month }, monthLabel(m))));
  shellMount({ title: 'Attendance', sub: 'Month-end attendance and how it compares with last month', content: groups.length === 0 ? h('div', { class: 'card' }, emptyState('school', 'No classes are assigned to you yet. Ask the administrator.')) : [h('div', { class: 'row noprint', style: 'margin-bottom:14px;gap:10px;flex-wrap:wrap' }, pick, mon), out] });
  if (!AT.group) return drawAttSchool(out);
  const g = AT.group;
  const d = await api('GET', '/attendance?class_name=' + encodeURIComponent(g.class_name) + '&section=' + encodeURIComponent(g.section) + '&month=' + AT.month);
  const body = h('div');
  const tabs = h('div', { class: 'pills noprint', style: 'margin-bottom:12px' });
  const draw = () => {
    fill(tabs, [['enter', 'Enter attendance'], ['report', 'Report & comparison']].map(([k, l]) => h('button', { class: 'pill' + (AT.tab === k ? ' on' : ''), onclick: () => { AT.tab = k; draw(); } }, l)));
    fill(body, AT.tab === 'enter' ? attEnter(d, g, draw) : attReport(d));
  };
  fill(out, tabs, body);
  draw();
}

function attEnter(d, g, redraw) {
  const wd = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 31, value: d.working_days || '', placeholder: 'e.g. 24', style: 'max-width:110px', 'aria-label': 'Working days in the month' });
  const inputs = new Map();
  const wdNow = () => parseInt(wd.value, 10) || 0;
  const pctCell = new Map();
  const upd = (s) => {
    const el = pctCell.get(s.id), v = inputs.get(s.id).value.trim(), w = wdNow();
    if (v === '' || !w) return fill(el, h('span', { class: 'mute' }, '–'));
    const n = parseFloat(v);
    if (isNaN(n) || n < 0 || n > w || (n * 2) % 1 !== 0) return fill(el, h('span', { class: 'pd small' }, 'Check'));
    const p = Math.round(n / w * 1000) / 10;
    fill(el, h('b', {}, p + '%'), ' ', attBadge(p >= 90 ? 'good' : p < 75 ? 'low' : 'fair'));
  };
  const rows = d.students.map((s) => {
    const inp = h('input', { type: 'text', inputmode: 'decimal', value: s.present == null ? '' : s.present, style: 'width:90px;text-align:center', 'aria-label': 'Days present for ' + s.name, oninput: () => upd(s) });
    inputs.set(s.id, inp); const pc = h('td', {}); pctCell.set(s.id, pc);
    return h('tr', {}, h('td', { class: 'num cx' }, s.roll_no), h('td', {}, h('b', {}, s.name), h('div', { class: 'small mute cm' }, 'Roll ' + s.roll_no)), h('td', {}, inp), pc, h('td', { class: 'cx' }, s.prev_pct == null ? h('span', { class: 'mute' }, '–') : s.prev_pct + '%'));
  });
  wd.oninput = () => d.students.forEach(upd);
  const err = h('div', { class: 'err-msg' });
  const save = h('button', { class: 'btn', onclick: async () => {
    err.textContent = '';
    const w = wdNow();
    if (w < 1 || w > 31) { err.textContent = 'Enter the working days in the month first (1 to 31).'; return; }
    const entries = d.students.map((s) => { const v = inputs.get(s.id).value.trim(); return { student_id: s.id, present: v === '' ? null : parseFloat(v) }; });
    const bad = d.students.find((s, i) => entries[i].present != null && (isNaN(entries[i].present) || entries[i].present < 0 || entries[i].present > w || (entries[i].present * 2) % 1 !== 0));
    if (bad) { err.textContent = 'Check the days present for ' + bad.name + ': between 0 and ' + w + ', in whole or half days.'; return; }
    save.disabled = true; save.textContent = 'Saving…';
    try { const r = await api('PUT', '/attendance', { class_name: g.class_name, section: g.section, month: AT.month, working_days: w, entries }); toast('Saved attendance for ' + r.saved + ' students'); AT.tab = 'report'; render(); }
    catch (e) { err.textContent = e.message; save.disabled = false; save.textContent = 'Save attendance'; }
  } }, 'Save attendance');
  const fillAll = h('button', { class: 'btn sm ghost', onclick: () => { const w = wdNow(); if (!w) { err.textContent = 'Enter the working days first.'; return; } err.textContent = ''; d.students.forEach((s) => { const i = inputs.get(s.id); if (i.value.trim() === '') { i.value = w; upd(s); } }); } }, 'Mark blanks fully present');
  setTimeout(() => d.students.forEach(upd), 0);
  return h('div', { class: 'card' },
    h('div', { class: 'row sp', style: 'flex-wrap:wrap;gap:10px' }, h('div', {}, h('h3', { style: 'margin:0' }, g.label + ' · ' + monthLabel(d.month)), h('div', { class: 'small mute' }, 'Enter the days each student was present. Use .5 for a half day.' + (d.updated_at ? ' Last saved ' + fmtTs(d.updated_at) + '.' : ''))),
      h('label', { class: 'row', style: 'gap:8px;flex-wrap:nowrap' }, h('span', { class: 'small' }, 'Working days'), wd)),
    h('div', { class: 'row', style: 'margin:12px 0;gap:10px' }, fillAll),
    d.students.length === 0 ? emptyState('users', 'No students in this class yet.') :
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Roll', 'Student', 'Days present', 'This month', 'Last month'].map((x, i) => h('th', { class: i === 0 || i === 4 ? 'cx' : '' }, x)))), h('tbody', {}, rows))),
    err, h('div', { class: 'row', style: 'margin-top:12px' }, save));
}

function attReport(d) {
  const sm = d.summary, g = AT.group;
  if (!sm.entered) return h('div', { class: 'card' }, emptyState('cal', 'No attendance entered for ' + monthLabel(d.month) + ' yet. Use "Enter attendance".'));
  const list = d.students.filter((s) => s.pct != null).sort((a, b) => a.pct - b.pct);
  const missing = d.students.filter((s) => s.pct == null);
  const trendMax = 100;
  const trend = h('div', { class: 'rbars' }, d.trend.map((t) => h('div', { class: 'rbar' }, h('div', { class: 'rl' }, monthLabel(t.month).replace(/ \d{4}$/, (m) => ' ’' + m.slice(3))),
    h('div', { class: 'rtrack' }, t.avg_pct != null && h('div', { class: 'rfill', style: 'width:' + Math.min(trendMax, t.avg_pct) + '%;background:' + (t.avg_pct >= 90 ? 'var(--olive)' : t.avg_pct < 75 ? 'var(--pink)' : 'var(--butter)') })),
    h('div', { class: 'rv' }, t.avg_pct == null ? '–' : t.avg_pct + '%'))));
  const dir = sm.change == null ? '' : sm.change > 0 ? 'Up ' + sm.change + ' points from ' + monthLabel(d.prev_month) : sm.change < 0 ? 'Down ' + Math.abs(sm.change) + ' points from ' + monthLabel(d.prev_month) : 'Same as ' + monthLabel(d.prev_month);
  return h('section', { class: 'rcard' },
    h('div', { class: 'rhead' }, h('div', { class: 'rschool' }, 'GCM CONVENT SCHOOL'), h('div', { class: 'rtitle' }, 'Monthly Attendance Report'), h('div', { class: 'rper' }, g.label + ' · ' + monthLabel(d.month) + ' · ' + d.working_days + ' working days')),
    h('div', { class: 'stats' },
      statCard('', pctTxt(sm.avg_pct), 'Class attendance', dir || monthLabel(d.month), sm.change == null ? '' : sm.change >= 0 ? 't-olive' : 't-pink'),
      statCard('', pctTxt(sm.prev_avg_pct), monthLabel(d.prev_month), sm.prev_avg_pct == null ? 'No attendance entered' : d.prev_working_days + ' working days'),
      statCard('', sm.low, 'Below ' + d.rules.low_below + '%', sm.low ? 'need attention' : 'none', sm.low ? 't-pink' : ''),
      statCard('', sm.perfect, 'Full attendance', sm.good + ' at ' + d.rules.good_from + '% or more')),
    h('div', { class: 'row sp noprint', style: 'margin:14px 0 4px' }, h('h3', { style: 'margin:0' }, 'Students'), h('button', { class: 'btn sm', onclick: () => window.print() }, 'Print report')),
    h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Roll', 'Student', monthLabel(d.prev_month), monthLabel(d.month), 'Change', 'Days absent', 'Status'].map((x, i) => h('th', { class: i === 0 ? 'cx' : '' }, x)))),
      h('tbody', {}, list.map((s) => h('tr', {}, h('td', { class: 'num cx' }, s.roll_no), h('td', {}, h('b', {}, s.name)), h('td', {}, s.prev_pct == null ? h('span', { class: 'mute' }, '–') : s.prev_pct + '%'), h('td', {}, h('b', {}, s.pct + '%')), h('td', {}, chg(s.change)),
        h('td', {}, String(Math.round((d.working_days - s.present) * 2) / 2)), h('td', {}, attBadge(s.tag))))))),
    missing.length > 0 && h('div', { class: 'small mute noprint', style: 'margin-top:8px' }, 'Not entered yet: ' + missing.map((s) => s.name).join(', ')),
    h('h4', {}, 'Class attendance, last six months'), trend, h('div', { class: 'small mute' }, 'Good: ' + d.rules.good_from + '% or more · Fair: ' + d.rules.low_below + '–' + d.rules.good_from + '% · Low: below ' + d.rules.low_below + '%'),
    h('div', { class: 'rsign' }, h('div', {}, 'Class Teacher'), h('div', {}, 'Principal')));
}

async function drawAttSchool(out) {
  const d = await api('GET', '/admin/attendance?month=' + AT.month);
  const sm = d.summary;
  const dir = sm.change == null ? monthLabel(d.month) : sm.change > 0 ? 'Up ' + sm.change + ' points from ' + monthLabel(d.prev_month) : sm.change < 0 ? 'Down ' + Math.abs(sm.change) + ' points from ' + monthLabel(d.prev_month) : 'Same as ' + monthLabel(d.prev_month);
  const status = { done: ['green', 'Done'], partial: ['yellow', 'Partly entered'], none: ['red', 'Not entered'] };
  fill(out,
    h('div', { class: 'stats' }, statCard('', pctTxt(sm.avg_pct), 'School attendance', dir, sm.change == null ? '' : sm.change >= 0 ? 't-olive' : 't-pink'), statCard('', pctTxt(sm.prev_avg_pct), monthLabel(d.prev_month), 'last month'),
      statCard('', sm.done + ' / ' + sm.sections, 'Sections done', sm.done === sm.sections ? 'all entered' : (sm.sections - sm.done) + ' still to enter', sm.done === sm.sections ? '' : 't-butter'), statCard('', sm.entered + ' / ' + sm.students, 'Students entered', monthLabel(d.month))),
    h('div', { class: 'card' }, h('h3', {}, 'Sections · ' + monthLabel(d.month)), d.sections.length === 0 ? emptyState('school', 'No classes yet.') :
      h('div', { class: 'tscroll' }, h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ['Section', 'Entered', monthLabel(d.prev_month), monthLabel(d.month), 'Change', 'Below 75%', 'Status'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.sections.map((x) => h('tr', { class: 'click', onclick: () => { AT.group = { class_name: x.class_name, section: x.section }; AT.tab = 'report'; render(); } }, h('td', {}, h('b', {}, x.label)), h('td', {}, x.entered + ' / ' + x.total), h('td', {}, pctTxt(x.prev_avg_pct)), h('td', {}, h('b', {}, pctTxt(x.avg_pct))), h('td', {}, chg(x.change)), h('td', {}, x.entered ? x.low : '–'),
          h('td', {}, h('span', { class: 'badge ' + status[x.status][0] }, status[x.status][1])))))))));
}
