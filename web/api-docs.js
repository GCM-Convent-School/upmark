'use strict';
// UpMark API docs: renders the endpoint reference from /api/docs/openapi.json and lets you try calls with your own key.
const $ = (id) => document.getElementById(id);
const el = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) { if (v === false || v == null) continue; if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
};
// md: just **bold** and `code`, built as DOM nodes (the spec is ours, but nothing here uses innerHTML)
const md = (t) => String(t || '').split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((x) => x.startsWith('**') ? el('b', {}, x.slice(2, -2)) : x.startsWith('`') ? el('code', {}, x.slice(1, -1)) : x);
const origin = location.origin;
$('base').textContent = origin;
$('first').textContent = 'curl -H "Authorization: Bearer upk_live_YOUR_KEY" \\\n  "' + origin + '/v1/students/ADM20221011/summary?days=7"';

const keyStore = { get: () => sessionStorage.getItem('upk') || '', set: (v) => sessionStorage.setItem('upk', v) };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function exampleUrl(path, op) {
  let p = path, qs = [];
  for (const prm of op.parameters || []) {
    if (prm.in === 'path') p = p.replace('{' + prm.name + '}', encodeURIComponent(prm.example || 'x'));
  }
  if ((op.parameters || []).some((x) => x.name === 'days')) qs.push('days=7');
  if (op.operationId === 'listExams') qs.push('limit=5');
  if (op.operationId === 'listStudents') qs.push('limit=5');
  return p + (qs.length ? '?' + qs.join('&') : '');
}

function paramTable(op) {
  const ps = op.parameters || [];
  if (!ps.length) return null;
  return el('table', { class: 't' }, el('thead', {}, el('tr', {}, ['Parameter', 'In', 'Description'].map((x) => el('th', {}, x)))),
    el('tbody', {}, ps.map((p) => el('tr', {}, el('td', {}, el('code', {}, p.name), p.required ? ' *' : ''), el('td', {}, p.in), el('td', {}, md(p.description), p.schema && p.schema.enum ? ' One of: ' + p.schema.enum.join(', ') + '.' : '', p.example !== undefined ? [' Example: ', el('code', {}, String(p.example))] : null)))));
}

function endpoint(path, method, op) {
  const url = exampleUrl(path, op), id = op.operationId;
  const input = el('input', { value: url, 'aria-label': 'Request path', spellcheck: 'false' });
  const status = el('div', { class: 'status' }), out = el('pre', { class: 'out', hidden: '' });
  const send = async () => {
    if (!keyStore.get()) { status.textContent = 'Paste an API key at the top of the Endpoints section first.'; return; }
    status.textContent = 'Sending…'; out.hidden = true;
    const t0 = performance.now();
    try {
      const init = { method: method.toUpperCase(), headers: { Authorization: 'Bearer ' + keyStore.get() } };
      if (method === 'post') { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(op.requestBody.content['application/json'].example); }
      const r = await fetch(input.value, init);
      const text = await r.text(); let shown = text;
      try { shown = JSON.stringify(JSON.parse(text), null, 2); } catch (_) {}
      status.textContent = r.status + ' ' + r.statusText + ' · ' + Math.round(performance.now() - t0) + ' ms · ' + text.length + ' bytes';
      out.textContent = shown.length > 20000 ? shown.slice(0, 20000) + '\n… (' + (shown.length - 20000) + ' more characters)' : shown; out.hidden = false;
    } catch (e) { status.textContent = 'Request failed: ' + e.message; }
  };
  const ok = op.responses['200'];
  const ex = ok && ok.content && ok.content['application/json'].example;
  const body = op.requestBody && op.requestBody.content['application/json'].example;
  return el('div', { class: 'ep', id }, el('div', { class: 'line' }, el('span', { class: 'pill ' + method }, method.toUpperCase()), el('span', { class: 'path' }, path), el('span', { class: 'scope' }, op['x-scope'] ? 'scope: ' + op['x-scope'] : 'any key')),
    el('h3', {}, op.summary), el('p', {}, md(op.description)),
    paramTable(op),
    body ? [el('h4', {}, 'Request body'), el('pre', { class: 'code' }, JSON.stringify(body, null, 2))] : null,
    el('details', {}, el('summary', {}, 'Example response'), el('pre', { class: 'code' }, JSON.stringify(ex, null, 2))),
    el('div', { class: 'try' }, el('div', { class: 'row' }, input, el('button', { onclick: send }, 'Send')), status, out));
}

(async () => {
  const spec = await (await fetch('/api/docs/openapi.json')).json();
  const root = $('endpoints');
  const keybar = el('div', { class: 'keybar' }, el('b', {}, 'Your key (kept in this tab only):'),
    el('input', { type: 'password', placeholder: 'upk_live_…', value: keyStore.get(), autocomplete: 'off', 'aria-label': 'API key', style: 'padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font-family:ui-monospace,Menlo,monospace', oninput: (e) => keyStore.set(e.target.value.trim()) }),
    el('button', { class: 'ghost', onclick: () => { keyStore.set(''); location.reload(); } }, 'Forget'));
  const tags = spec.tags.map((t) => t.name);
  const byTag = {};
  for (const [path, ops] of Object.entries(spec.paths)) for (const [m, op] of Object.entries(ops)) (byTag[op.tags[0]] ||= []).push([path, m, op]);
  root.append(el('section', { id: 'endpoints-top' }, el('h2', {}, 'Endpoints'), el('p', {}, 'Each call can be tried from here with your own key. Calls made here are real and appear in the key\'s audit log.'), keybar));
  const nav = $('nav'); nav.append(el('div', { class: 'g' }, 'Guide'));
  for (const [i, l] of [['overview', 'Overview'], ['auth', 'Authentication'], ['conventions', 'Conventions'], ['numbers', 'How numbers are made'], ['links', 'Parent links']]) nav.append(el('a', { href: '#' + i }, l));
  for (const t of tags) {
    if (!byTag[t]) continue;
    nav.append(el('div', { class: 'g' }, t));
    root.append(el('h2', { id: 'tag-' + slug(t), style: 'margin-top:30px' }, t));
    for (const [path, m, op] of byTag[t]) { root.append(endpoint(path, m, op)); nav.append(el('a', { href: '#' + op.operationId }, el('span', { class: 'm ' + m }, m.toUpperCase()), path.replace('/v1', ''))); }
  }
  nav.append(el('div', { class: 'g' }, 'More'), el('a', { href: '#soon' }, 'Not available yet'), el('a', { href: '/api/docs/openapi.json' }, 'OpenAPI JSON'));
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
})();
