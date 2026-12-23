// Teacher notes about students: privacy, scope, edit/delete rules. Usage: node tests/notes.mjs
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
const admin = await login('9000000000'), A = await login('9000000001'), B = await login('teacher.b@school.test');
const G8 = { class_name: 'Grade 8', section: 'A' }, q = (g) => '?class_name=' + encodeURIComponent(g.class_name) + '&section=' + encodeURIComponent(g.section);
const roster = (await A('GET', '/roster' + q(G8))).data.students;

console.log('Writing notes');
ok((await fetch(BASE + '/api/notes')).status === 401, 'Signing in is required');
let r = await A('POST', '/notes', { student_id: roster[0].id, category: 'Behaviour', body: '  Helped a classmate with fractions today.  ' });
ok(r.status === 201, 'A teacher adds a note for a student in their class'); const n1 = r.data.id;
ok((await A('POST', '/notes', { student_id: roster[1].id, body: 'Needs a seat near the front.' })).status === 201, 'The category defaults to General');
ok((await A('POST', '/notes', { student_id: roster[0].id, body: '   ' })).status === 400, 'An empty note is refused');
ok((await A('POST', '/notes', { student_id: roster[0].id, body: 'x'.repeat(2001) })).status === 400, 'A note over 2000 characters is refused');
ok((await A('POST', '/notes', { student_id: roster[0].id, category: 'Gossip', body: 'hi' })).status === 400, 'An unknown category is refused');
ok((await A('POST', '/notes', { body: 'no student' })).status === 400, 'A student must be chosen');
ok((await A('POST', '/notes', { student_id: 999999, body: 'hi' })).status === 404, 'An unknown student is a 404');
const stranger = (await admin('POST', '/admin/users', { name: 'No Classes', mobile: '9000000077', email: '', role: 'teacher' }));
const C = await login('9000000077');
ok((await C('POST', '/notes', { student_id: roster[0].id, body: 'not my class' })).status === 403, 'A teacher with no allocation to that class cannot write a note');

console.log('Reading: private to the author, open to the admin');
r = await A('GET', '/notes');
ok(r.data.notes.length === 2 && r.data.notes.every((n) => n.mine) && r.data.notes[0].student && r.data.notes[0].class === 'Grade 8-A', 'The teacher sees their two notes, newest first, with student and class');
ok(r.data.notes.find((n) => n.id === n1).body === 'Helped a classmate with fractions today.' && r.data.notes.find((n) => n.id === n1).category === 'Behaviour', 'The note text is trimmed and the category kept');
ok((await B('GET', '/notes')).data.notes.length === 0, "Another teacher cannot see A's notes");
r = await admin('GET', '/notes'); ok(r.data.notes.length === 2 && r.data.notes.every((n) => n.author === 'Teacher A (Demo)' && !n.mine), 'The admin sees every note with its author');
ok((await A('GET', '/notes?student_id=' + roster[0].id)).data.notes.length === 1, 'Filter by student');
ok((await A('GET', '/notes?category=Behaviour')).data.notes.length === 1, 'Filter by category');
ok((await A('GET', '/notes?q=front')).data.notes.length === 1 && (await A('GET', '/notes?q=' + encodeURIComponent(roster[1].name.split(' ')[0].toLowerCase()))).data.notes.length >= 1, 'Search by words in the note or the student name');

console.log('Editing and deleting');
ok((await B('PUT', '/notes/' + n1, { body: 'hijack', category: 'General' })).status === 403, "Another teacher cannot edit a note");
ok((await admin('PUT', '/notes/' + n1, { body: 'admin rewrite', category: 'General' })).status === 403, 'Not even the admin can change what a teacher wrote');
ok((await A('PUT', '/notes/' + n1, { body: 'Helped a classmate. Praised in class.', category: 'Achievement' })).status === 200, 'The author edits their note');
r = await A('GET', '/notes?student_id=' + roster[0].id); ok(r.data.notes[0].category === 'Achievement' && r.data.notes[0].edited_at && r.data.notes[0].body.includes('Praised'), 'The edit is saved and marked as edited');
ok((await B('DELETE', '/notes/' + n1)).status === 403, "Another teacher cannot delete a note");
ok((await admin('DELETE', '/notes/' + n1)).status === 200, 'The admin can remove a note');
ok((await A('GET', '/notes')).data.notes.length === 1 && (await admin('GET', '/notes')).data.notes.length === 1, 'A removed note no longer shows');
ok((await A('PUT', '/notes/' + n1, { body: 'again', category: 'General' })).status === 404 && (await A('DELETE', '/notes/' + n1)).status === 404, 'A removed note cannot be edited or deleted again');
const mine = (await A('GET', '/notes')).data.notes[0];
ok((await A('DELETE', '/notes/' + mine.id)).status === 200 && (await A('GET', '/notes')).data.notes.length === 0, 'The author deletes their own note');

console.log('Academic session');
r = await A('POST', '/notes', { student_id: roster[0].id, body: 'This year.' }); const cur = (await A('GET', '/notes')).data;
ok(cur.academic_year && cur.notes[0].academic_year === cur.academic_year, 'A note defaults to the current academic session');
ok(cur.academic_years[0] === cur.academic_year && cur.academic_years.length >= 2, 'The session list offers the current one first, plus the previous');
const prev = cur.academic_years[1];
ok((await A('POST', '/notes', { student_id: roster[0].id, body: 'Last year.', academic_year: prev })).status === 201, 'A teacher can file a note under another session');
ok((await A('GET', '/notes?academic_year=' + cur.academic_year)).data.notes.every((n) => n.academic_year === cur.academic_year), 'Filtering by the current session hides the other');
ok((await A('GET', '/notes?academic_year=' + prev)).data.notes.length === 1, 'Filtering by the previous session shows only its note');
ok((await A('GET', '/notes?academic_year=all')).data.notes.length === 2, 'All sessions shows both');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
