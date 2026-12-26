// UpMark API engine (/v1): keys and scopes, approved-only data, summaries with rank and comparison, filters, links. Usage: node tests/api.mjs
const BASE = process.env.BASE || 'http://localhost:8080';
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? '  PASS ' : '  FAIL ') + m); };

async function login(ident) {
  const r = await fetch(BASE + '/api/auth/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: ident }) });
  const { dev_code } = await r.json();
  const v = await fetch(BASE + '/api/auth/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: ident, code: dev_code }) });
  const cookie = v.headers.get('set-cookie').split(';')[0];
  return async (method, path, body) => {
    const res = await fetch(BASE + '/api' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rea', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = {}; try { data = await res.json(); } catch {}
    return { status: res.status, data };
  };
}
const v1 = (key) => async (path, body, extra = {}) => {
  const res = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json', ...extra }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let j = {}; try { j = JSON.parse(text); } catch {}
  return { status: res.status, data: j.data, meta: j.meta, error: j.error, text, headers: res.headers };
};
const ld = (n) => { const d = new Date(Date.now() - n * 864e5); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const today = ld(0), old = ld(10);
const G8 = { class_name: 'Grade 8', section: 'A' };

const admin = await login('9000000000');
const A = await login('9000000001');

console.log('Keys are made only in the app, by an admin');
ok((await A('POST', '/admin/api-keys', { name: 'x', scopes: ['marks:read'] })).status === 403, 'A teacher cannot create a key');
ok((await admin('POST', '/admin/api-keys', { name: '', scopes: ['marks:read'] })).status === 400, 'A key needs a name');
ok((await admin('POST', '/admin/api-keys', { name: 'x', scopes: ['bogus'] })).status === 400, 'Unknown scopes are refused');
const mk = async (name, scopes, classes = []) => (await admin('POST', '/admin/api-keys', { name, scopes, classes })).data;
const full = await mk('School app', ['marks:read', 'analytics:read', 'students:read', 'pii:read', 'links:create']);
ok(/^upk_live_[0-9a-f]{48}$/.test(full.key), 'A full key is returned once');
const listed = (await admin('GET', '/admin/api-keys')).data.keys;
ok(listed.length === 1 && !JSON.stringify(listed).includes(full.key) && listed[0].prefix === full.key.slice(0, 13), 'The list shows only a prefix, never the key');
const noPii = (await mk('Lean', ['marks:read', 'analytics:read', 'students:read'])).key;
const marksOnly = (await mk('Marks only', ['marks:read'])).key;
const g10only = (await mk('Grade 10 only', ['marks:read', 'analytics:read', 'students:read'], ['Grade 10'])).key;
const K = v1(full.key);

console.log('Authentication');
ok((await v1(null)('/v1/whoami')).status === 401, 'No key is refused');
ok((await v1('upk_live_nope')('/v1/whoami')).status === 401, 'A wrong key is refused');
let r = await K('/v1/whoami'); ok(r.status === 200 && r.data.scopes.includes('pii:read'), 'whoami shows the key scopes');
ok((await v1(marksOnly)('/v1/classes/Grade%208/summary')).status === 403, 'A key without analytics:read is refused summaries');

console.log('Build approved and draft tests');
const roster = (await A('GET', '/exams/' + (await A('POST', '/exams', { ...G8, category: 'Formative', sub_type: 'FA1', date: old, subjects: ['Hindi'], max_total: 20 })).data.exam_id)).data.roster;
ok(roster.length >= 30, 'Grade 8-A roster loaded (' + roster.length + ')');
const hindiOldPct = (i) => (10 + (i % 5)) / 20 * 100, hindiPct = (i) => (8 + ((i * 3) % 12)) / 20 * 100, mathPct = (i) => (20 - (i % 7)) / 20 * 100;
async function sheet(sub_type, date, subject, mark, finalize) {
  let q = await A('GET', '/exams');
  const c = await A('POST', '/exams/resolve', { ...G8, category: sub_type === 'SA2' ? 'Summative' : 'Formative', sub_type, date, subjects: [subject], max_total: 20 });
  let id = c.data.exam_id || (c.data.exam && c.data.exam.id);
  if (!id) { const m = await A('POST', '/exams', { ...G8, category: sub_type === 'SA2' ? 'Summative' : 'Formative', sub_type, date, subjects: [subject], max_total: 20 }); id = m.data.exam_id; }
  const e = (await A('GET', '/exams/' + id)).data.roster;
  const put = await A('PUT', '/exams/' + id + '/marks', { entries: e.map((s, i) => ({ student_id: s.id, subject, status: '', comps: [mark(i)] })) });
  if (put.status !== 200) console.log('put failed', put.status, JSON.stringify(put.data).slice(0, 200));
  if (finalize) { const f = await A('POST', '/exams/' + id + '/finalize', {}); if (f.status !== 200) console.log('finalize failed', JSON.stringify(f.data).slice(0, 200)); const ap = await admin('POST', '/admin/exams/' + id + '/approve', {}); if (ap.status !== 200) console.log('approve failed', JSON.stringify(ap.data).slice(0, 200)); }
  return id;
}
// the first sheet above only created the draft for the old date: fill and approve it now
const exOld = await sheet('FA1', old, 'Hindi', (i) => 10 + (i % 5), true);
const exHindi = await sheet('FA2', today, 'Hindi', (i) => 8 + ((i * 3) % 12), true);
const exMath = await sheet('FA3', today, 'Mathematics', (i) => 20 - (i % 7), true);
const exDraft = await sheet('SA2', today, 'Hindi', () => 1, false);
const adm = (i) => roster[i].admission_no;

console.log('Exams list: approved only, with a polling cursor');
r = await K('/v1/exams?class=Grade%208');
ok(r.status === 200 && r.data.count === 3 && !r.data.exams.some((e) => e.exam_id === exDraft), 'Three approved tests; the draft is not shared');
const first = r.data.exams[0];
r = await K('/v1/exams?approved_since=' + encodeURIComponent(first.approved_at)); ok(r.data.exams.every((e) => e.approved_at > first.approved_at || e.approved_at === first.approved_at ? e.approved_at > first.approved_at : true), 'approved_since returns only later approvals');
r = await K('/v1/exams?limit=2'); ok(r.data.count === 2 && r.meta.next_cursor, 'limit gives a next_cursor');
r = await K('/v1/exams?limit=2&cursor=' + encodeURIComponent(r.meta.next_cursor)); ok(r.data.count === 1 && !r.meta.next_cursor, 'The cursor continues to the end');
r = await K('/v1/exams?class=Grade%208&subject=mathematics'); ok(r.data.count === 1 && r.data.exams[0].exam_id === exMath, 'subject filter narrows the list');

console.log('Student marks');
r = await K('/v1/students/' + adm(0) + '/marks?days=30');
ok(r.status === 200 && r.data.count === 3 && r.data.student.name && r.data.student.father_mobile, 'All three approved marks, with the student name and parent mobile');
ok(!r.data.marks.some((m) => m.exam_id === exDraft), 'Draft marks are never returned');
r = await K('/v1/students/' + adm(0) + '/marks?days=3'); ok(r.data.count === 2, 'days=3 leaves out the test from ten days ago');
r = await K('/v1/students/' + adm(0) + '/marks?days=30&subject=Hindi&include=class_avg');
ok(r.data.count === 2 && r.data.marks.every((m) => typeof m.class_avg_pct === 'number'), 'subject filter and include=class_avg');
r = await K('/v1/students/' + adm(0) + '/marks?days=30&format=csv'); ok(/^exam_id,date/.test(r.text) && r.text.trim().split('\n').length === 4, 'CSV export');
r = await K('/v1/students/NOPE/marks'); ok(r.status === 404, 'Unknown admission number is a 404');
r = await v1(noPii)('/v1/students/' + adm(0) + '/marks?days=30'); ok(r.status === 200 && r.data.student.name === undefined && r.data.student.father_mobile === undefined && r.data.student.admission_no, 'Without pii:read only the admission number is shown');
r = await v1(g10only)('/v1/students/' + adm(0) + '/marks'); ok(r.status === 403, 'A class-limited key cannot read another class');

console.log('Student summary: rank across the class, comparison with the previous period');
const avgs = roster.map((_, i) => (hindiPct(i) + mathPct(i)) / 2).map((x) => Math.round(x * 10) / 10);
const rankOf = (i) => 1 + avgs.filter((x) => x > avgs[i]).length;
r = await K('/v1/students/' + adm(0) + '/summary?days=7');
const s = r.data;
ok(Math.abs(s.overall.avg_pct - avgs[0]) < 0.11, 'Overall average is ' + avgs[0] + ' (got ' + s.overall.avg_pct + ')');
ok(s.overall.rank === rankOf(0) && s.overall.of === roster.length && s.rank_scope === 'class', 'Rank ' + rankOf(0) + ' of ' + roster.length + ' across the whole class');
const prevAvg = Math.round(hindiOldPct(0) * 10) / 10;
ok(s.comparison.previous_period.avg_pct === prevAvg && Math.abs(s.comparison.previous_period.delta_pct - (avgs[0] - prevAvg)) < 0.11, 'Previous period (the 7 days before) average ' + prevAvg + ', delta ' + s.comparison.previous_period.delta_pct);
const prevDate = new Date(Date.now() - 7 * 864e5);
ok(s.comparison.previous_period.to === ld(7) && s.comparison.previous_period.from === ld(13), 'Previous window is the 7 days ending the day before this one');
const sub = Object.fromEntries(s.subjects.map((x) => [x.subject, x]));
ok(sub.Hindi.avg_pct === hindiPct(0) && sub.Hindi.delta_pct === Math.round((hindiPct(0) - hindiOldPct(0)) * 10) / 10 && sub.Mathematics.delta_pct === null, 'Per-subject averages; delta only where the previous period has data');
r = await K('/v1/students/' + adm(0) + '/summary?days=7&compare=none'); ok(r.data.comparison === undefined, 'compare=none drops the comparison');
r = await K('/v1/students/' + adm(0) + '/summary?days=7&fields=overall'); ok(Object.keys(r.data).join() === 'overall', 'fields= keeps only what is asked for');
r = await K('/v1/students/' + adm(0) + '/summary?from=' + ld(13) + '&to=' + today + '&include=series&group_by=day');
ok(r.data.series.length === 2 && r.data.period.days === 14, 'Explicit from/to and a daily series');
const et = r.headers.get('etag'); r = await K('/v1/students/' + adm(0) + '/summary?from=' + ld(13) + '&to=' + today + '&include=series&group_by=day', undefined, { 'If-None-Match': et });
ok(r.status === 304, 'Unchanged data answers 304 via ETag');
r = await K('/v1/students/' + adm(0) + '/summary?days=400'); ok(r.status === 400, 'Windows over 366 days are refused');

console.log('Class and school level');
r = await K('/v1/classes/grade%208/summary?days=7&include=students');
const c = r.data;
ok(r.status === 200 && c.overall.students_with_data === roster.length && c.students.length === roster.length, 'Class summary covers all ' + roster.length + ' students');
ok(c.students[0].rank === 1 && c.students.every((x, i, a) => i === 0 || x.avg_pct <= a[i - 1].avg_pct) && c.students[0].name && c.students[0].mother_mobile, 'Students come ranked best first, with names and parent mobiles');
ok(c.subjects.length === 2 && c.comparison.previous_period.delta_pct !== null && c.distribution.bands.length === 10, 'Subjects, comparison and score bands');
r = await K('/v1/classes/Grade%208/summary?days=7&section=Z&include=students'); ok(r.status === 200 && r.data.students.length === 0, 'An empty section returns no students');
r = await v1(noPii)('/v1/classes/Grade%208/summary?days=7&include=students'); ok(r.data.students[0].name === undefined && r.data.students[0].admission_no, 'Class student rows hide names without pii:read');
r = await K('/v1/classes/Grade%208/summary?days=7&include=students&limit=5'); ok(r.data.students.length === 5 && r.meta.next_cursor === '5', 'Students are paged');
r = await K('/v1/classes/Grade%208/summary?days=7&format=csv&include=students'); ok(/^admission_no,name/.test(r.text), 'Class CSV');
ok((await v1(g10only)('/v1/classes/Grade%208/summary')).status === 403, 'Class-limited key refused for Grade 8');
ok((await K('/v1/classes/Grade%2099/summary')).status === 404, 'Unknown class is a 404');
r = await K('/v1/school/summary?days=7&include=teachers,matrix');
ok(r.status === 200 && r.data.by_class.some((x) => x.class === 'Grade 8' && x.avg_pct !== null) && r.data.by_teacher.length >= 1 && r.data.matrix.length >= 2, 'School summary by class, subject, teacher and class-by-subject');
r = await v1(g10only)('/v1/school/summary?days=7'); ok(r.data.by_class.every((x) => x.class === 'Grade 10'), 'School summary respects the key class limit');

console.log('Roster');
r = await K('/v1/students?class=Grade%208&limit=10'); ok(r.data.count === 10 && r.meta.next_cursor && r.data.students[0].father_mobile, 'Roster pages with parent contacts');
r = await v1(marksOnly)('/v1/students'); ok(r.status === 403, 'Roster needs students:read');

console.log('Class-wide marks in one paged call');
r = await K('/v1/classes/Grade%208/marks?days=30');
ok(r.status === 200 && r.data.count === roster.length * 3 && r.data.marks.every((m) => m.admission_no && m.exam_id && m.name !== undefined), 'One row per student, test and subject (' + r.data.count + '), with admission_no and exam_id');
const m0 = r.data.marks.find((m) => m.admission_no === adm(0).toUpperCase() && m.exam_id === exHindi);
ok(m0 && m0.pct === hindiPct(0) && m0.subject === 'Hindi' && m0.max === 20 && m0.tag === 'average', 'Fields match the per-student marks endpoint');
let all = [], cur = '', pages = 0;
do { r = await K('/v1/classes/Grade%208/marks?days=30&limit=50' + (cur ? '&cursor=' + cur : '')); all.push(...r.data.marks); cur = r.meta.next_cursor; pages++; } while (cur);
ok(pages === 3 && all.length === roster.length * 3 && new Set(all.map((m) => m.admission_no + m.exam_id + m.subject)).size === all.length, 'Paging with limit=50 walks all rows once (' + pages + ' pages)');
r = await K('/v1/classes/Grade%208/marks?exam_id=' + exHindi); ok(r.data.count === roster.length && r.data.marks.every((m) => m.exam_id === exHindi), 'exam_id picks one test');
r = await K('/v1/classes/Grade%208/marks?exam_id=' + exOld + ',' + exMath); ok(r.data.count === roster.length * 2, 'exam_id takes several tests, with no date limit (one is 10 days old)');
r = await K('/v1/classes/Grade%208/marks?exam_id=' + exOld + '&days=3'); ok(r.data.count === 0, 'An explicit window still applies');
r = await K('/v1/classes/Grade%208/marks?exam_id=' + exDraft); ok(r.data.count === 0, 'A draft test number returns nothing');
r = await K('/v1/classes/Grade%208/marks?days=30&section=Z'); ok(r.data.count === 0, 'section filter');
r = await K('/v1/classes/Grade%208/marks?days=30&subject=mathematics'); ok(r.data.count === roster.length, 'subject filter');
r = await K('/v1/classes/Grade%208/marks?days=30&format=csv'); ok(/^admission_no,exam_id/.test(r.text) && r.text.trim().split('\n').length === roster.length * 3 + 1, 'CSV has every row');
ok((await K('/v1/classes/Grade%208/marks?exam_id=abc')).status === 400, 'A bad exam_id is a 400');
r = await v1(noPii)('/v1/classes/Grade%208/marks?days=30&limit=2'); ok(r.data.marks[0].name === undefined && r.data.marks[0].admission_no, 'Names only with pii:read');
ok((await v1(g10only)('/v1/classes/Grade%208/marks')).status === 403, 'Class-limited key refused');
ok((await v1(marksOnly)('/v1/classes/Grade%208/marks?limit=1')).status === 200, 'marks:read is enough');
ok((await K('/v1/classes/Grade%2099/marks')).status === 404, 'Unknown class is a 404');

console.log('A key keeps working while its rate limit is raised');
ok((await A('PUT', '/admin/api-keys/' + full.id, { rate_per_min: 600 })).status === 403, 'A teacher cannot change a key');
ok((await admin('PUT', '/admin/api-keys/' + full.id, { rate_per_min: 5 })).status === 400, 'Rate limit below 10 is refused');
ok((await admin('PUT', '/admin/api-keys/' + full.id, { rate_per_min: 600 })).status === 200, 'Admin raises the key to 600 a minute');
r = await K('/v1/whoami'); ok(r.data.rate_per_min === 600 && r.headers.get('x-ratelimit-limit') === '600', 'The same key now has 600 a minute');
ok((await admin('GET', '/admin/api-keys')).data.keys.find((k) => k.id === full.id).rate_per_min === 600, 'The admin list shows it');

console.log('One-click parent link: the admission number, no expiry');
r = await K('/v1/links', { admission_no: adm(0) });
ok(r.status === 200 && r.data.url.endsWith('/#/l/' + encodeURIComponent(adm(0).toUpperCase())), 'Link is the app address plus the admission number');
const ex = async (a) => fetch(BASE + '/api/parent/link', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'rea' }, body: JSON.stringify({ admission_no: a }) });
let res = await ex(encodeURIComponent(adm(0)));
const ck = (res.headers.get('set-cookie') || '').split(';')[0];
ok(res.status === 200 && ck.startsWith('rea_parent='), 'Opening the link signs the parent in');
res = await fetch(BASE + '/api/parent/report', { headers: { cookie: ck, 'X-Requested-With': 'rea' } });
ok(res.status === 200 && (await res.json()).student.name === roster[0].name, "The session shows that child's report");
res = await ex(encodeURIComponent(adm(0))); ok(res.status === 200, 'The same link works again');
ok((await ex('NOPE')).status === 401, 'An unknown admission number is refused');
ok((await fetch(BASE + '/api/parent/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 403, 'The exchange needs the CSRF header');
ok((await v1(marksOnly)('/v1/links', { admission_no: adm(0) })).status === 403, 'Creating a link needs links:create');

console.log('Insights: teacher effectiveness, turnaround, test quality');
const B = await login('teacher.b@school.test');
// one deliberately weak sheet by Teacher B: nearly everyone near full marks, so it is too easy and does not separate students
{
  const c = await B('POST', '/exams', { ...G8, category: 'Formative', sub_type: 'FA4', date: today, subjects: ['Science'], max_total: 20 });
  const id = c.data.exam_id, e = (await B('GET', '/exams/' + id)).data.roster;
  await B('PUT', '/exams/' + id + '/marks', { entries: e.map((st, i) => ({ student_id: st.id, subject: 'Science', status: '', comps: [i % 3 === 0 ? 20 : 19] })) });
  await B('POST', '/exams/' + id + '/finalize', {});
  ok((await admin('POST', '/admin/exams/' + id + '/approve', {})).status === 200, 'Approve the too-easy Science sheet');
}
r = await K('/v1/insights/teachers?days=30&include=tests');
const T = Object.fromEntries(r.data.teachers.map((t) => [t.teacher, t]));
ok(r.status === 200 && T['Teacher A (Demo)'] && T['Teacher B (Demo)'], 'Both teachers appear');
ok(T['Teacher A (Demo)'].effectiveness.scored_marks === roster.length * 3 && T['Teacher A (Demo)'].effectiveness.verdict !== 'too_few_marks', "Teacher A's " + roster.length * 3 + ' marks are enough to judge');
ok(T['Teacher B (Demo)'].effectiveness.value_add_pts > 3 && T['Teacher B (Demo)'].effectiveness.verdict === 'above', "Science at ~97% against students' other subjects shows as above typical (" + T['Teacher B (Demo)'].effectiveness.value_add_pts + ')');
ok(T['Teacher A (Demo)'].assignments.includes('Grade 8-A Hindi') && typeof T['Teacher A (Demo)'].effectiveness.vs_class_pct === 'number', 'Assignments and vs-class figure are given');
const tn = T['Teacher A (Demo)'].turnaround;
ok(tn.locked === 3 && tn.open_drafts === 1 && tn.stale_drafts === 0 && Math.abs(tn.on_time_pct - 66.7) < 0.1 && tn.median_days_to_lock < 1, 'Turnaround: 3 locked, 2 of 3 on time (one test was 10 days old), 1 open draft');
ok(T['Teacher B (Demo)'].test_quality.flagged === 1 && T['Teacher B (Demo)'].test_quality.too_easy === 1, "Teacher B's easy sheet is flagged");
const sci = r.data.tests.find((t) => t.subject === 'Science');
ok(sci.verdict === 'review' && sci.flags.includes('too_easy') && sci.flags.includes('low_spread') && sci.avg_pct > 95, 'The Science sheet is flagged too_easy and low_spread');
ok(r.data.tests[0].verdict === 'review' && r.data.tests.every((t) => t.exam_id !== exDraft), 'Flagged sheets come first; drafts are never judged');
r = await K('/v1/insights/tests?days=30&flag=too_easy'); ok(r.data.tests.length >= 1 && r.data.tests.every((t) => t.flags.includes('too_easy')), 'flag= narrows the list');
r = await K('/v1/insights/tests?days=30&flag=too_hard'); ok(r.data.tests.length === 0, 'No sheet is too hard');
r = await v1(g10only)('/v1/insights/teachers?days=30'); ok(r.data.teachers.length === 0, 'A Grade-10-only key sees no Grade 8 teachers');
ok((await v1(marksOnly)('/v1/insights/teachers')).status === 403, 'Insights need analytics:read');
ok((await A('GET', '/admin/insights/teachers')).status === 403, 'A teacher cannot open the admin insights');
r = await admin('GET', '/admin/insights/teachers?days=30'); ok(r.status === 200 && r.data.teachers.length === 2, 'Admin portal sees every teacher');
r = await A('GET', '/insights/me?days=30'); ok(r.status === 200 && r.data.me.teacher === 'Teacher A (Demo)' && r.data.tests.every((t) => t.teacher === 'Teacher A (Demo)'), 'A teacher sees only their own numbers and tests');
r = await B('GET', '/insights/me?days=30'); ok(r.data.me.teacher === 'Teacher B (Demo)' && r.data.tests.length === 1, "Teacher B sees only B's sheet");

console.log('Insights: the whole school');
ok((await A('GET', '/admin/insights/school')).status === 403, 'A teacher cannot open the school report');
ok((await admin('GET', '/admin/insights/school?period=year')).status === 400, 'An unknown period is refused');
for (const p of ['week', 'month', 'quarter', 'till_date']) {
  const s = await admin('GET', '/admin/insights/school?period=' + p);
  ok(s.status === 200 && s.data.school.marks > 0 && /^The school averages/.test(s.data.headline) && Array.isArray(s.data.focus) && s.data.teachers.need === (p === 'quarter' ? 2 : 3), 'School report by ' + p + ': ' + s.data.headline);
}

console.log('Insights: subject effectiveness and parent engagement per class');
r = await K('/v1/insights/classes/Grade%208?days=30');
let cls = r.data.classes[0], subj = Object.fromEntries(cls.subjects.map((x) => [x.subject, x]));
ok(r.status === 200 && Object.keys(subj).sort().join() === 'Hindi,Mathematics,Science', 'Three subjects in Grade 8');
ok(subj.Science.value_add_pts > 3 && subj.Science.verdict === 'above' && subj.Science.teachers[0] === 'Teacher B (Demo)' && subj.Science.vs_class_pct > 0, 'Science stands out above the other subjects and names its teacher');
ok(cls.engagement.reports_sent === 0 && cls.engagement.seen_pct === null && cls.engagement.parents_signed_in_30d === 1, 'No weekly report published yet; one family has signed in through a link');
ok((await A('POST', '/admin/weekly/publish', {})).status === 403, 'Only an admin can publish weekly reports now');
ok((await admin('POST', '/admin/weekly/publish', {})).status === 200, 'Admin publishes the weekly reports that are due');
r = await K('/v1/insights/classes/Grade%208?days=30'); cls = r.data.classes[0];
ok(cls.engagement.reports_sent === roster.length && cls.engagement.reports_seen === 0 && cls.engagement.seen_pct === 0 && cls.engagement.students_never_seen === roster.length, 'Report sent to every family, none opened yet');
const dd = new Date(Date.now() - 10 * 864e5), mon = new Date(dd.getFullYear(), dd.getMonth(), dd.getDate() - ((dd.getDay() + 6) % 7));
const week = mon.getFullYear() + '-' + String(mon.getMonth() + 1).padStart(2, '0') + '-' + String(mon.getDate()).padStart(2, '0');
res = await fetch(BASE + '/api/parent/seen', { method: 'POST', headers: { cookie: ck, 'X-Requested-With': 'rea', 'Content-Type': 'application/json' }, body: JSON.stringify({ week }) });
ok(res.status === 200, 'A parent taps "I have seen this"');
r = await K('/v1/insights/engagement?days=30'); cls = r.data.classes.find((c) => c.class === 'Grade 8').engagement;
ok(cls.reports_seen === 1 && Math.abs(cls.seen_pct - 2.9) < 0.1 && cls.students_never_seen === roster.length - 1 && cls.weeks.length === 1 && cls.weeks[0].week === week, 'Engagement: 1 of ' + roster.length + ' opened (' + cls.seen_pct + '%), weekly breakdown');
r = await admin('GET', '/admin/insights/classes?days=30'); ok(r.status === 200 && r.data.classes.some((c) => c.class === 'Grade 8' && c.subjects.length === 3), 'Admin portal gets class insights');
ok((await v1(g10only)('/v1/insights/classes/Grade%208')).status === 403, 'Class-limited key refused for Grade 8 insights');

console.log('Public documentation at /api/docs');
res = await fetch(BASE + '/api/docs'); const html = await res.text();
ok(res.status === 200 && /text\/html/.test(res.headers.get('content-type')) && html.includes('UpMark API') && html.includes('/api-docs.js'), 'The docs page opens without a key');
res = await fetch(BASE + '/api/docs/openapi.json'); const spec = await res.json();
ok(res.status === 200 && spec.openapi.startsWith('3.') && Object.keys(spec.paths).length === 14, 'OpenAPI spec lists 14 paths');
ok((await fetch(BASE + '/api-docs.js')).status === 200 && (await fetch(BASE + '/api-docs.css')).status === 200, 'Docs script and styles are served');
// every documented GET really exists and answers 200 with a full key
let bad = [];
for (const [p, ops] of Object.entries(spec.paths)) {
  if (!ops.get) continue;
  const u = p.replace('{adm}', adm(0)).replace('{class}', 'Grade%208');
  const rr = await K(u + (p.includes('summary') || p.includes('insights') ? '?days=7' : ''));
  if (rr.status !== 200) bad.push(p + ' -> ' + rr.status);
}
ok(bad.length === 0, 'Every documented GET path answers 200' + (bad.length ? ': ' + bad.join(', ') : ''));
ok(Object.entries(spec.paths).every(([p, ops]) => Object.values(ops).every((o) => o.summary && o.description && o.responses['200'])), 'Every operation has a summary, description and example response');

console.log('Audit, revoke, rate limit');
const keyId = listed[0].id;
const audit = (await admin('GET', '/admin/api-keys/' + keyId + '/audit')).data.calls;
ok(audit.length > 10 && audit.some((x) => x.status === 304) && audit.every((x) => x.path.startsWith('/v1/')), 'Every call is audited');
const lim = await mk('Tiny', ['marks:read']); await admin('POST', '/admin/api-keys', { name: 'bad rate', scopes: ['marks:read'], rate_per_min: 5 }).then((x) => ok(x.status === 400, 'Rate limit below 10 is refused'));
const rev = await admin('POST', '/admin/api-keys/' + lim.id + '/revoke', {}); ok(rev.status === 200, 'A key can be revoked');
ok((await v1(lim.key)('/v1/whoami')).status === 401, 'A revoked key stops working at once');
const rate = (await admin('POST', '/admin/api-keys', { name: 'Fast', scopes: ['marks:read'], rate_per_min: 10 })).data.key;
let last = 0; for (let i = 0; i < 12; i++) last = (await v1(rate)('/v1/whoami')).status;
ok(last === 429, 'Calls over the per-minute limit get 429');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
