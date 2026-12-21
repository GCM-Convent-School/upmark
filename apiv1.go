package main

// UpMark API engine, v1: a read-mostly machine API for other school systems.
//
//   - Auth is an API key (Authorization: Bearer upk_live_...), never a browser session. Keys carry scopes and an
//     optional class limit, are stored hashed, rate limited per minute and every call is audited.
//   - Only approved tests (exams.approved_at<>'') ever leave. Drafts and locked-but-unapproved sheets do not.
//   - Marks are normalised to % of each test's maximum. Absent (AB) is counted but not averaged; excused (EX) is ignored.
//   - Rank is across the WHOLE class (all sections), on the average % for the period (1 decimal, ties share a rank).
//   - Comparison is with the previous period of the same length, ending the day before this one starts.

import (
	"bytes"
	"compress/gzip"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var apiScopes = []string{"marks:read", "analytics:read", "students:read", "pii:read", "links:create"}

type apiKey struct {
	ID      int64
	Name    string
	Scopes  map[string]bool
	Classes map[string]bool // upper-case class names; empty means every class
	Rate    int
}

func (k *apiKey) classOK(class string) bool {
	return len(k.Classes) == 0 || k.Classes[strings.ToUpper(strings.TrimSpace(class))]
}
func (k *apiKey) pii() bool { return k.Scopes["pii:read"] }
func (k *apiKey) limitList() []string {
	var l []string
	for c := range k.Classes {
		l = append(l, c)
	}
	sort.Strings(l)
	return l
}

func (a *App) lookupKey(tok string) *apiKey {
	if !strings.HasPrefix(tok, "upk_") {
		return nil
	}
	var k apiKey
	var scopes, classes string
	err := a.db.QueryRow(`SELECT id,name,scopes,class_limit,rate_per_min FROM api_keys WHERE key_hash=? AND revoked_at=''`, sha(tok)).
		Scan(&k.ID, &k.Name, &scopes, &classes, &k.Rate)
	if err != nil {
		return nil
	}
	k.Scopes, k.Classes = map[string]bool{}, map[string]bool{}
	for _, s := range strings.Split(scopes, ",") {
		if s = strings.TrimSpace(s); s != "" {
			k.Scopes[s] = true
		}
	}
	for _, c := range strings.Split(classes, ",") {
		if c = strings.ToUpper(strings.TrimSpace(c)); c != "" {
			k.Classes[c] = true
		}
	}
	return &k
}

var apiRate = struct {
	sync.Mutex
	m map[int64][]time.Time
}{m: map[int64][]time.Time{}}

// apiAllow is a sliding one-minute window per key.
func apiAllow(k *apiKey) (int, bool) {
	apiRate.Lock()
	defer apiRate.Unlock()
	cut := time.Now().Add(-time.Minute)
	keep := apiRate.m[k.ID][:0]
	for _, t := range apiRate.m[k.ID] {
		if t.After(cut) {
			keep = append(keep, t)
		}
	}
	if len(keep) >= k.Rate {
		apiRate.m[k.ID] = keep
		return 0, false
	}
	apiRate.m[k.ID] = append(keep, time.Now())
	return k.Rate - len(keep) - 1, true
}

type statusWriter struct {
	http.ResponseWriter
	code, bytes int
}

func (s *statusWriter) WriteHeader(c int) { s.code = c; s.ResponseWriter.WriteHeader(c) }
func (s *statusWriter) Write(b []byte) (int, error) {
	if s.code == 0 {
		s.code = 200
	}
	n, err := s.ResponseWriter.Write(b)
	s.bytes += n
	return n, err
}

var auditN int64
var apiLastUsed sync.Map

func (a *App) auditAPI(id int64, r *http.Request, code, size int, d time.Duration) {
	if code == 0 {
		code = 200
	}
	p := r.URL.Path
	if q := r.URL.RawQuery; q != "" {
		if len(q) > 200 {
			q = q[:200]
		}
		p += "?" + q
	}
	a.db.Exec(`INSERT INTO api_audit(key_id,ts,method,path,status,bytes,ms) VALUES(?,?,?,?,?,?,?)`, id, nowStr(), r.Method, p, code, size, d.Milliseconds())
	if atomic.AddInt64(&auditN, 1)%500 == 0 {
		a.db.Exec(`DELETE FROM api_audit WHERE ts<?`, time.Now().UTC().AddDate(0, 0, -90).Format(time.RFC3339))
	}
	if t, ok := apiLastUsed.Load(id); !ok || time.Since(t.(time.Time)) > time.Minute {
		apiLastUsed.Store(id, time.Now())
		a.db.Exec(`UPDATE api_keys SET last_used_at=? WHERE id=?`, nowStr(), id)
	}
}

// v1 wraps an API handler: key check, scope check, rate limit, audit.
func (a *App) v1(scope string, h func(http.ResponseWriter, *http.Request, *apiKey) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		var k *apiKey
		defer func() {
			if k != nil {
				a.auditAPI(k.ID, r, sw.code, sw.bytes, time.Since(start))
			}
		}()
		tok := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if tok == "" {
			tok = strings.TrimSpace(r.Header.Get("X-API-Key"))
		}
		if k = a.lookupKey(tok); k == nil {
			if !allowTry(r) {
				writeErr(sw, &apiErr{Code: 429, Msg: "Too many failed attempts. Wait a few minutes."})
				return
			}
			writeErr(sw, &apiErr{Code: 401, Msg: "Missing or invalid API key"})
			return
		}
		if scope != "" && !k.Scopes[scope] {
			writeErr(sw, forbidden("This API key does not have the '"+scope+"' scope"))
			return
		}
		left, ok := apiAllow(k)
		sw.Header().Set("X-RateLimit-Limit", strconv.Itoa(k.Rate))
		sw.Header().Set("X-RateLimit-Remaining", strconv.Itoa(left))
		if !ok {
			sw.Header().Set("Retry-After", "30")
			writeErr(sw, &apiErr{Code: 429, Msg: "Rate limit reached for this key. Try again shortly."})
			return
		}
		if err := h(sw, r, k); err != nil {
			writeErr(sw, err)
		}
	}
}

func (a *App) dataThrough() string {
	var s string
	a.db.QueryRow(`SELECT COALESCE(MAX(approved_at),'') FROM exams WHERE approved_at<>''`).Scan(&s)
	return s
}

// reply writes {"data":…,"meta":…} with an ETag over the data, gzip for bigger bodies and 304 for unchanged data.
func (a *App) reply(w http.ResponseWriter, r *http.Request, data any, extra map[string]any) error {
	body, err := json.Marshal(data)
	if err != nil {
		return err
	}
	etag := `"` + sha(string(body))[:16] + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private, max-age=0, must-revalidate")
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(304)
		return nil
	}
	meta := map[string]any{"generated_at": nowStr(), "data_through": a.dataThrough()}
	for k, v := range extra {
		meta[k] = v
	}
	mb, _ := json.Marshal(meta)
	out := append(append(append([]byte(`{"data":`), body...), []byte(`,"meta":`)...), mb...)
	out = append(out, '}')
	w.Header().Set("Content-Type", "application/json")
	if len(out) > 1024 && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		zw.Write(out)
		zw.Close()
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Vary", "Accept-Encoding")
		out = buf.Bytes()
	}
	w.WriteHeader(200)
	_, err = w.Write(out)
	return err
}

func csvSafe(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
}

func writeCSV(w http.ResponseWriter, name string, head []string, rows [][]string) error {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`.csv"`)
	cw := csv.NewWriter(w)
	cw.Write(head)
	for _, r := range rows {
		for i := range r {
			r[i] = csvSafe(r[i])
		}
		cw.Write(r)
	}
	cw.Flush()
	return cw.Error()
}

func wantCSV(q url.Values) bool { return strings.EqualFold(q.Get("format"), "csv") }

// ---------- query helpers ----------

func csvSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, p := range strings.Split(s, ",") {
		if p = strings.ToLower(strings.TrimSpace(p)); p != "" {
			m[p] = true
		}
	}
	return m
}

func r1(f float64) float64 { return math.Round(f*10) / 10 }

// pick applies ?fields= / ?exclude= to the top-level keys of an object.
func pick(q url.Values, m map[string]any) map[string]any {
	fields, excl := csvSet(q.Get("fields")), csvSet(q.Get("exclude"))
	if len(fields) == 0 && len(excl) == 0 {
		return m
	}
	out := map[string]any{}
	for k, v := range m {
		lk := strings.ToLower(k)
		if (len(fields) > 0 && !fields[lk]) || excl[lk] {
			continue
		}
		out[k] = v
	}
	return out
}

func pageParams(q url.Values, def, max int) (limit, offset int) {
	limit, _ = strconv.Atoi(q.Get("limit"))
	if limit < 1 {
		limit = def
	}
	if limit > max {
		limit = max
	}
	offset, _ = strconv.Atoi(q.Get("cursor"))
	if offset < 0 {
		offset = 0
	}
	return
}

type window struct {
	From, To string
	Days     int
}

func parseWindow(q url.Values) (window, error) {
	f, t := q.Get("from"), q.Get("to")
	if f != "" || t != "" {
		if f == "" || t == "" {
			return window{}, bad("give both from and to (YYYY-MM-DD), or use days")
		}
		ft, e1 := time.ParseInLocation(dayFmt, f, time.Local)
		tt, e2 := time.ParseInLocation(dayFmt, t, time.Local)
		if e1 != nil || e2 != nil {
			return window{}, bad("from and to must be dates like 2026-12-07")
		}
		if tt.Before(ft) {
			return window{}, bad("to is before from")
		}
		days := int(math.Round(tt.Sub(ft).Hours()/24)) + 1
		if days > 366 {
			return window{}, bad("the window can be at most 366 days")
		}
		return window{f, t, days}, nil
	}
	days, _ := strconv.Atoi(q.Get("days"))
	if days < 1 {
		days = 30
	}
	if days > 366 {
		return window{}, bad("days can be at most 366")
	}
	now := time.Now()
	return window{now.AddDate(0, 0, -(days - 1)).Format(dayFmt), now.Format(dayFmt), days}, nil
}

// prev is the window of the same length that ends the day before w starts.
func (w window) prev() window {
	f, _ := time.ParseInLocation(dayFmt, w.From, time.Local)
	return window{f.AddDate(0, 0, -w.Days).Format(dayFmt), f.AddDate(0, 0, -1).Format(dayFmt), w.Days}
}

func (w window) json() map[string]any {
	return map[string]any{"from": w.From, "to": w.To, "days": w.Days}
}

// filt narrows rows. eids and section are applied in SQL (used by the class-wide marks endpoint).
type filt struct {
	subjects, cats map[string]bool
	eids           []int64
	section        string
}

func parseFilt(q url.Values) filt {
	return filt{subjects: csvSet(q.Get("subject")), cats: csvSet(q.Get("category"))}
}

// ---------- rows and aggregation ----------

type mrow struct {
	sid, eid, owner          int64
	class, section, subject  string
	category, subType, topic string
	date, status, teacher    string
	total, max, pct          float64
	scored                   bool
}

func (f filt) ok(r *mrow) bool {
	if len(f.subjects) > 0 && !f.subjects[strings.ToLower(r.subject)] {
		return false
	}
	if len(f.cats) > 0 && !f.cats[strings.ToLower(r.category)] && !f.cats[strings.ToLower(r.subType)] {
		return false
	}
	return true
}

func placeholders(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }

func (a *App) loadRows(classes []string, sid int64, win window, f filt) ([]mrow, error) {
	q := `SELECT r.student_id, e.id, e.class_name, e.section, e.category, e.sub_type, e.topic, e.exam_date, r.subject, r.status, r.total, e.max_total, COALESCE(u.name,''), e.owner_id
		FROM results r JOIN exams e ON e.id=r.exam_id LEFT JOIN users u ON u.id=e.owner_id
		WHERE e.approved_at<>'' AND e.exam_date>=? AND e.exam_date<=?`
	args := []any{win.From, win.To}
	if len(classes) > 0 {
		q += ` AND UPPER(e.class_name) IN (` + placeholders(len(classes)) + `)`
		for _, c := range classes {
			args = append(args, strings.ToUpper(c))
		}
	}
	if sid != 0 {
		q += ` AND r.student_id=?`
		args = append(args, sid)
	}
	if len(f.eids) > 0 {
		q += ` AND e.id IN (` + placeholders(len(f.eids)) + `)`
		for _, id := range f.eids {
			args = append(args, id)
		}
	}
	if f.section != "" {
		q += ` AND UPPER(e.section)=?`
		args = append(args, f.section)
	}
	rows, err := a.db.Query(q+` ORDER BY e.exam_date, e.id, r.subject, r.student_id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []mrow
	for rows.Next() {
		var m mrow
		var total *float64
		if err := rows.Scan(&m.sid, &m.eid, &m.class, &m.section, &m.category, &m.subType, &m.topic, &m.date, &m.subject, &m.status, &total, &m.max, &m.teacher, &m.owner); err != nil {
			return nil, err
		}
		if total != nil {
			m.total = *total
		}
		if m.status == "" && total != nil && m.max > 0 {
			m.scored, m.pct = true, m.total/m.max*100
		}
		if f.ok(&m) {
			out = append(out, m)
		}
	}
	return out, rows.Err()
}

type acc struct {
	sum, sumsq, min, max float64
	n, absent            int
	below, excellent     int
	eids                 map[int64]bool
}

func (c *acc) add(m *mrow) {
	if m.scored {
		if c.n == 0 || m.pct < c.min {
			c.min = m.pct
		}
		if c.n == 0 || m.pct > c.max {
			c.max = m.pct
		}
		c.sum += m.pct
		c.sumsq += m.pct * m.pct
		c.n++
		switch perfTag(m.pct) {
		case "below":
			c.below++
		case "excellent":
			c.excellent++
		}
	} else if m.status == "AB" {
		c.absent++
	}
	if c.eids == nil {
		c.eids = map[int64]bool{}
	}
	c.eids[m.eid] = true
}

func (c *acc) avg1() float64 { return r1(c.sum / float64(c.n)) }
func (c *acc) avgOrNil() any {
	if c == nil || c.n == 0 {
		return nil
	}
	return c.avg1()
}
func (c *acc) std() float64 {
	if c.n < 2 {
		return 0
	}
	v := c.sumsq/float64(c.n) - math.Pow(c.sum/float64(c.n), 2)
	if v < 0 {
		v = 0
	}
	return r1(math.Sqrt(v))
}

func getAcc(m map[string]*acc, k string) *acc {
	c := m[k]
	if c == nil {
		c = &acc{}
		m[k] = c
	}
	return c
}

type cdata struct {
	rows    []mrow
	all     acc
	stu     map[int64]*acc
	stuSub  map[int64]map[string]*acc
	sub     map[string]*acc
	sec     map[string]*acc
	cls     map[string]*acc
	tchr    map[string]*acc
	matrix  map[string]*acc // class \x00 subject
	order   []rkStu
	rk      map[int64]rankInfo
	avgList []float64
}

type rkStu struct {
	sid int64
	avg float64
}

type rankInfo struct {
	Rank, Of int
	Pct      float64
	OK       bool
}

func buildCD(rows []mrow) *cdata {
	cd := &cdata{rows: rows, stu: map[int64]*acc{}, stuSub: map[int64]map[string]*acc{}, sub: map[string]*acc{}, sec: map[string]*acc{},
		cls: map[string]*acc{}, tchr: map[string]*acc{}, matrix: map[string]*acc{}}
	for i := range rows {
		m := &rows[i]
		cd.all.add(m)
		c := cd.stu[m.sid]
		if c == nil {
			c = &acc{}
			cd.stu[m.sid] = c
			cd.stuSub[m.sid] = map[string]*acc{}
		}
		c.add(m)
		getAcc(cd.stuSub[m.sid], m.subject).add(m)
		getAcc(cd.sub, m.subject).add(m)
		getAcc(cd.sec, m.section).add(m)
		getAcc(cd.cls, m.class).add(m)
		if m.teacher != "" {
			getAcc(cd.tchr, m.teacher).add(m)
		}
		getAcc(cd.matrix, m.class+"\x00"+m.subject).add(m)
	}
	return cd
}

// ranks builds the competition ranking (ties share a rank) over everyone with a scored mark in the window.
func (cd *cdata) ranks() {
	if cd.rk != nil {
		return
	}
	for sid, c := range cd.stu {
		if c.n > 0 {
			cd.order = append(cd.order, rkStu{sid, c.avg1()})
			cd.avgList = append(cd.avgList, c.avg1())
		}
	}
	sort.Slice(cd.order, func(i, j int) bool {
		if cd.order[i].avg != cd.order[j].avg {
			return cd.order[i].avg > cd.order[j].avg
		}
		return cd.order[i].sid < cd.order[j].sid
	})
	cd.rk = map[int64]rankInfo{}
	for i, o := range cd.order {
		rank := i + 1
		if i > 0 && cd.order[i-1].avg == o.avg {
			rank = cd.rk[cd.order[i-1].sid].Rank
		}
		cd.rk[o.sid] = rankInfo{rank, len(cd.order), percentileRank(o.avg, cd.avgList), true}
	}
}

func (cd *cdata) rank(sid int64) rankInfo { cd.ranks(); return cd.rk[sid] }

// subjectRank ranks a student within one subject across the class.
func (cd *cdata) subjectRank(sid int64, subject string) (int, int) {
	me := cd.stuSub[sid][subject]
	if me == nil || me.n == 0 {
		return 0, 0
	}
	x, better, of := me.avg1(), 0, 0
	for _, subs := range cd.stuSub {
		if o := subs[subject]; o != nil && o.n > 0 {
			of++
			if o.avg1() > x {
				better++
			}
		}
	}
	return better + 1, of
}

func tagOrNil(c *acc) any {
	if c == nil || c.n == 0 {
		return nil
	}
	return perfTag(c.avg1())
}

func deltaOf(cur, prev *acc) any {
	if cur == nil || prev == nil || cur.n == 0 || prev.n == 0 {
		return nil
	}
	return r1(cur.avg1() - prev.avg1())
}

func (cd *cdata) testCount() int { return len(cd.all.eids) }

// ---------- students ----------

type stuInfo struct {
	ID                                   int64
	Adm, Roll, Name, Class, Section      string
	Father, FatherMob, Mother, MotherMob string
	Gender                               string
	Active                               bool
}

const stuCols = `id, admission_no, roll_no, name, class_name, section, father_name, father_mobile, mother_name, mother_mobile, gender, active`

type scanner interface{ Scan(...any) error }

func scanStu(s scanner) (*stuInfo, error) {
	var x stuInfo
	var act int
	if err := s.Scan(&x.ID, &x.Adm, &x.Roll, &x.Name, &x.Class, &x.Section, &x.Father, &x.FatherMob, &x.Mother, &x.MotherMob, &x.Gender, &act); err != nil {
		return nil, err
	}
	x.Active = act == 1
	return &x, nil
}

func normAdm(s string) string { return strings.ToUpper(strings.TrimSpace(s)) }

func (a *App) studentByAdm(adm string) (*stuInfo, error) {
	adm = normAdm(adm)
	if adm == "" {
		return nil, bad("admission number is required")
	}
	rows, err := a.db.Query(`SELECT `+stuCols+` FROM students WHERE UPPER(TRIM(admission_no))=? AND active=1`, adm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []*stuInfo
	for rows.Next() {
		s, err := scanStu(rows)
		if err != nil {
			return nil, err
		}
		found = append(found, s)
	}
	switch len(found) {
	case 0:
		return nil, notFound("No active student with admission number " + adm)
	case 1:
		return found[0], nil
	}
	return nil, conflict("More than one active student has admission number "+adm+"; fix it in the SIS", nil)
}

func studentJSON(s *stuInfo, pii bool) map[string]any {
	m := map[string]any{"admission_no": s.Adm, "roll_no": s.Roll, "class": s.Class, "section": s.Section}
	if pii {
		m["name"], m["gender"] = s.Name, s.Gender
		m["father_name"], m["father_mobile"], m["mother_name"], m["mother_mobile"] = s.Father, s.FatherMob, s.Mother, s.MotherMob
	}
	return m
}

func (a *App) classStudents(class string) (map[int64]*stuInfo, error) {
	rows, err := a.db.Query(`SELECT `+stuCols+` FROM students WHERE UPPER(class_name)=UPPER(?)`, class)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]*stuInfo{}
	for rows.Next() {
		s, err := scanStu(rows)
		if err != nil {
			return nil, err
		}
		out[s.ID] = s
	}
	return out, rows.Err()
}

// canonicalClass resolves a class name from the URL (any case) to the SIS spelling and checks the key's class limit.
func (a *App) canonicalClass(k *apiKey, name string) (string, error) {
	var c string
	if err := a.db.QueryRow(`SELECT class_name FROM students WHERE UPPER(class_name)=UPPER(?) LIMIT 1`, strings.TrimSpace(name)).Scan(&c); err != nil {
		return "", notFound("Unknown class " + name)
	}
	if !k.classOK(c) {
		return "", forbidden("This API key cannot read class " + c)
	}
	return c, nil
}

// ---------- summaries ----------

func seriesOf(rows []mrow, sid int64, groupBy string) []map[string]any {
	buckets := map[string]*acc{}
	for i := range rows {
		m := &rows[i]
		if sid != 0 && m.sid != sid {
			continue
		}
		key := m.date
		if t, err := time.ParseInLocation(dayFmt, m.date, time.Local); err == nil {
			switch groupBy {
			case "week":
				key = weekStart(t).Format(dayFmt)
			case "month":
				key = t.Format("2006-01")
			}
		}
		getAcc(buckets, key).add(m)
	}
	keys := make([]string, 0, len(buckets))
	for k := range buckets {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := []map[string]any{}
	for _, k := range keys {
		c := buckets[k]
		out = append(out, map[string]any{"period": k, "avg_pct": c.avgOrNil(), "tests": c.n, "absent_tests": c.absent})
	}
	return out
}

func groupByParam(q url.Values) string {
	switch g := strings.ToLower(q.Get("group_by")); g {
	case "day", "month":
		return g
	}
	return "week"
}

func (a *App) studentSummary(k *apiKey, st *stuInfo, q url.Values) (map[string]any, window, error) {
	win, err := parseWindow(q)
	if err != nil {
		return nil, win, err
	}
	f, inc := parseFilt(q), csvSet(q.Get("include"))
	rows, err := a.loadRows([]string{st.Class}, 0, win, f)
	if err != nil {
		return nil, win, err
	}
	cur := buildCD(rows)
	var prev *cdata
	cmp := !strings.EqualFold(q.Get("compare"), "none")
	if cmp {
		pr, err := a.loadRows([]string{st.Class}, 0, win.prev(), f)
		if err != nil {
			return nil, win, err
		}
		prev = buildCD(pr)
	}
	me, ri := cur.stu[st.ID], cur.rank(st.ID)
	overall := map[string]any{"avg_pct": me.avgOrNil(), "tag": tagOrNil(me), "tests": 0, "absent_tests": 0,
		"class_avg_pct": cur.all.avgOrNil(), "rank": nil, "of": ri.Of, "percentile": nil}
	if me != nil {
		overall["tests"], overall["absent_tests"] = me.n, me.absent
	}
	if ri.OK {
		overall["rank"], overall["of"], overall["percentile"] = ri.Rank, ri.Of, ri.Pct
	} else {
		overall["of"] = len(cur.order)
	}
	subjects := []map[string]any{}
	names := make([]string, 0)
	for s := range cur.stuSub[st.ID] {
		names = append(names, s)
	}
	sort.Strings(names)
	for _, s := range names {
		c := cur.stuSub[st.ID][s]
		rk, of := cur.subjectRank(st.ID, s)
		row := map[string]any{"subject": s, "avg_pct": c.avgOrNil(), "class_avg_pct": cur.sub[s].avgOrNil(), "tests": c.n, "absent_tests": c.absent, "tag": tagOrNil(c)}
		if c.n > 0 {
			row["best_pct"], row["worst_pct"], row["rank"], row["of"] = r1(c.max), r1(c.min), rk, of
		}
		if prev != nil {
			row["delta_pct"] = deltaOf(c, prev.stuSub[st.ID][s])
		}
		subjects = append(subjects, row)
	}
	out := map[string]any{"scope": map[string]any{"level": "student", "student": studentJSON(st, k.pii())}, "period": win.json(),
		"rank_scope": "class", "overall": overall, "subjects": subjects}
	if prev != nil {
		pw := win.prev()
		pc, pr := prev.stu[st.ID], prev.rank(st.ID)
		cb := map[string]any{"from": pw.From, "to": pw.To, "avg_pct": pc.avgOrNil(), "tests": 0, "rank": nil, "of": len(prev.order),
			"delta_pct": deltaOf(me, pc), "rank_delta": nil}
		if pc != nil {
			cb["tests"] = pc.n
		}
		if pr.OK {
			cb["rank"] = pr.Rank
			if ri.OK {
				cb["rank_delta"] = pr.Rank - ri.Rank // positive = moved up
			}
		}
		out["comparison"] = map[string]any{"previous_period": cb}
	}
	if inc["series"] {
		out["series"] = seriesOf(cur.rows, st.ID, groupByParam(q))
	}
	return out, win, nil
}

// ---------- handlers ----------

func (a *App) v1WhoAmI(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	scopes := []string{}
	for _, s := range apiScopes {
		if k.Scopes[s] {
			scopes = append(scopes, s)
		}
	}
	return a.reply(w, r, map[string]any{"key": k.Name, "scopes": scopes, "classes": k.limitList(), "rate_per_min": k.Rate}, nil)
}

func (a *App) v1StudentMarks(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	st, err := a.studentByAdm(r.PathValue("adm"))
	if err != nil {
		return err
	}
	if !k.classOK(st.Class) {
		return forbidden("This API key cannot read class " + st.Class)
	}
	q := r.URL.Query()
	win, err := parseWindow(q)
	if err != nil {
		return err
	}
	rows, err := a.loadRows([]string{st.Class}, st.ID, win, parseFilt(q))
	if err != nil {
		return err
	}
	// every approved mark of the student in the window; class average per test+subject only if asked
	var clsAvg map[string]float64
	if csvSet(q.Get("include"))["class_avg"] && len(rows) > 0 {
		clsAvg = map[string]float64{}
		cr, err := a.db.Query(`SELECT r.exam_id, r.subject, AVG(r.total*100.0/e.max_total) FROM results r JOIN exams e ON e.id=r.exam_id
			WHERE UPPER(e.class_name)=UPPER(?) AND e.approved_at<>'' AND e.exam_date>=? AND e.exam_date<=? AND r.status='' AND r.total IS NOT NULL AND e.max_total>0
			GROUP BY r.exam_id, r.subject`, st.Class, win.From, win.To)
		if err != nil {
			return err
		}
		for cr.Next() {
			var e int64
			var s string
			var v float64
			cr.Scan(&e, &s, &v)
			clsAvg[fmt.Sprint(e, "|", s)] = r1(v)
		}
		cr.Close()
	}
	limit, off := pageParams(q, 500, 2000)
	end := off + limit
	next := ""
	if end < len(rows) {
		next = strconv.Itoa(end)
	} else {
		end = len(rows)
	}
	if off > len(rows) {
		off = len(rows)
	}
	marks := []map[string]any{}
	for _, m := range rows[off:end] {
		row := map[string]any{"exam_id": m.eid, "date": m.date, "category": m.category, "test": m.subType, "topic": m.topic, "subject": m.subject,
			"status": m.status, "score": nil, "max": m.max, "pct": nil, "tag": nil}
		if m.scored {
			row["score"], row["pct"], row["tag"] = m.total, r1(m.pct), perfTag(m.pct)
		}
		if clsAvg != nil {
			if v, ok := clsAvg[fmt.Sprint(m.eid, "|", m.subject)]; ok {
				row["class_avg_pct"] = v
			}
		}
		marks = append(marks, row)
	}
	if wantCSV(q) {
		var tab [][]string
		for _, m := range marks {
			tab = append(tab, []string{fmt.Sprint(m["exam_id"]), fmt.Sprint(m["date"]), fmt.Sprint(m["category"]), fmt.Sprint(m["test"]), fmt.Sprint(m["subject"]),
				fmt.Sprint(m["status"]), cell(m["score"]), fmt.Sprint(m["max"]), cell(m["pct"])})
		}
		return writeCSV(w, "marks-"+st.Adm, []string{"exam_id", "date", "category", "test", "subject", "status", "score", "max", "pct"}, tab)
	}
	return a.reply(w, r, map[string]any{"student": studentJSON(st, k.pii()), "period": win.json(), "count": len(marks), "marks": marks},
		map[string]any{"next_cursor": next})
}

func cell(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func (a *App) v1StudentSummary(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	st, err := a.studentByAdm(r.PathValue("adm"))
	if err != nil {
		return err
	}
	if !k.classOK(st.Class) {
		return forbidden("This API key cannot read class " + st.Class)
	}
	q := r.URL.Query()
	out, _, err := a.studentSummary(k, st, q)
	if err != nil {
		return err
	}
	if wantCSV(q) {
		var tab [][]string
		for _, s := range out["subjects"].([]map[string]any) {
			tab = append(tab, []string{fmt.Sprint(s["subject"]), cell(s["avg_pct"]), cell(s["class_avg_pct"]), fmt.Sprint(s["tests"]), cell(s["rank"]), cell(s["of"]), cell(s["delta_pct"])})
		}
		return writeCSV(w, "summary-"+st.Adm, []string{"subject", "avg_pct", "class_avg_pct", "tests", "rank", "of", "delta_pct"}, tab)
	}
	return a.reply(w, r, pick(q, out), nil)
}

// v1ClassMarks returns every approved mark of a class in one paged call: one row per student, test and subject.
// It exists so another system can sync a whole class without one call per student.
func (a *App) v1ClassMarks(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	class, err := a.canonicalClass(k, r.PathValue("class"))
	if err != nil {
		return err
	}
	q := r.URL.Query()
	f := parseFilt(q)
	for _, p := range strings.Split(q.Get("exam_id"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			id, err := strconv.ParseInt(p, 10, 64)
			if err != nil || id < 1 {
				return bad("exam_id must be a comma separated list of test numbers")
			}
			f.eids = append(f.eids, id)
		}
	}
	if len(f.eids) > 200 {
		return bad("at most 200 exam_id values per call")
	}
	f.section = strings.ToUpper(strings.TrimSpace(q.Get("section")))
	var win window
	if len(f.eids) > 0 && q.Get("from") == "" && q.Get("to") == "" && q.Get("days") == "" {
		win = window{From: "2000-01-01", To: "2999-12-31"} // named tests: no date limit
	} else if win, err = parseWindow(q); err != nil {
		return err
	}
	rows, err := a.loadRows([]string{class}, 0, win, f)
	if err != nil {
		return err
	}
	roster, err := a.classStudents(class)
	if err != nil {
		return err
	}
	limit, off := pageParams(q, 1000, 5000)
	if wantCSV(q) {
		limit, off = len(rows)+1, 0
	}
	if off > len(rows) {
		off = len(rows)
	}
	end, next := off+limit, ""
	if end < len(rows) {
		next = strconv.Itoa(end)
	} else {
		end = len(rows)
	}
	marks := make([]map[string]any, 0, end-off)
	for _, m := range rows[off:end] {
		row := map[string]any{"admission_no": "", "exam_id": m.eid, "section": m.section, "date": m.date, "category": m.category, "test": m.subType, "topic": m.topic,
			"subject": m.subject, "status": m.status, "score": nil, "max": m.max, "pct": nil, "tag": nil}
		if st := roster[m.sid]; st != nil {
			row["admission_no"] = st.Adm
			if k.pii() {
				row["name"] = st.Name
			}
		}
		if m.scored {
			row["score"], row["pct"], row["tag"] = m.total, r1(m.pct), perfTag(m.pct)
		}
		marks = append(marks, pick(q, row))
	}
	if wantCSV(q) {
		var tab [][]string
		for _, m := range marks {
			tab = append(tab, []string{cell(m["admission_no"]), cell(m["exam_id"]), cell(m["section"]), cell(m["date"]), cell(m["category"]), cell(m["test"]), cell(m["subject"]), cell(m["status"]), cell(m["score"]), cell(m["max"]), cell(m["pct"])})
		}
		return writeCSV(w, "class-marks-"+class, []string{"admission_no", "exam_id", "section", "date", "category", "test", "subject", "status", "score", "max", "pct"}, tab)
	}
	return a.reply(w, r, map[string]any{"class": class, "period": win.json(), "count": len(marks), "marks": marks}, map[string]any{"next_cursor": next})
}

func (a *App) v1ClassSummary(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	class, err := a.canonicalClass(k, r.PathValue("class"))
	if err != nil {
		return err
	}
	q := r.URL.Query()
	win, err := parseWindow(q)
	if err != nil {
		return err
	}
	f, inc := parseFilt(q), csvSet(q.Get("include"))
	section := strings.ToUpper(strings.TrimSpace(q.Get("section")))
	roster, err := a.classStudents(class)
	if err != nil {
		return err
	}
	cmp := !strings.EqualFold(q.Get("compare"), "none")
	load := func(w window) (*cdata, *cdata, error) {
		rows, err := a.loadRows([]string{class}, 0, w, f)
		if err != nil {
			return nil, nil, err
		}
		all := buildCD(rows)
		if section == "" {
			return all, all, nil
		}
		var sr []mrow
		for _, m := range rows {
			if strings.ToUpper(m.section) == section {
				sr = append(sr, m)
			}
		}
		return all, buildCD(sr), nil
	}
	all, view, err := load(win)
	if err != nil {
		return err
	}
	var pall, pview *cdata
	if cmp {
		if pall, pview, err = load(win.prev()); err != nil {
			return err
		}
	}
	total := 0
	for _, s := range roster {
		if s.Active && (section == "" || strings.ToUpper(s.Section) == section) {
			total++
		}
	}
	withData, tags := 0, map[string]int{}
	bands := make([]int, 10)
	for _, c := range view.stu {
		if c.n == 0 {
			continue
		}
		withData++
		tags[perfTag(c.avg1())]++
		b := int(c.avg1() / 10)
		if b > 9 {
			b = 9
		}
		if b < 0 {
			b = 0
		}
		bands[b]++
	}
	bandOut := []map[string]any{}
	for i, n := range bands {
		bandOut = append(bandOut, map[string]any{"from": i * 10, "to": i*10 + 10, "students": n})
	}
	overall := map[string]any{"avg_pct": view.all.avgOrNil(), "tag": tagOrNil(&view.all), "tests": view.testCount(), "scored_marks": view.all.n,
		"absent_marks": view.all.absent, "students_total": total, "students_with_data": withData}
	subjects := []map[string]any{}
	names := []string{}
	for s := range view.sub {
		names = append(names, s)
	}
	sort.Strings(names)
	for _, s := range names {
		c := view.sub[s]
		stu := 0
		for _, subs := range view.stuSub {
			if o := subs[s]; o != nil && o.n > 0 {
				stu++
			}
		}
		row := map[string]any{"subject": s, "avg_pct": c.avgOrNil(), "tests": len(c.eids), "scored_marks": c.n, "students": stu, "std_dev": c.std(), "below_marks": c.below, "excellent_marks": c.excellent, "absent_marks": c.absent}
		if c.n > 0 {
			row["best_pct"], row["worst_pct"] = r1(c.max), r1(c.min)
		}
		if pview != nil {
			row["delta_pct"] = deltaOf(c, pview.sub[s])
		}
		subjects = append(subjects, row)
	}
	secs := []map[string]any{}
	secNames := []string{}
	for s := range view.sec {
		secNames = append(secNames, s)
	}
	sort.Strings(secNames)
	for _, s := range secNames {
		c := view.sec[s]
		row := map[string]any{"section": s, "avg_pct": c.avgOrNil(), "scored_marks": c.n, "tests": len(c.eids)}
		if pview != nil {
			row["delta_pct"] = deltaOf(c, pview.sec[s])
		}
		secs = append(secs, row)
	}
	out := map[string]any{"scope": map[string]any{"level": "class", "class": class, "section": nilIfBlank(section)}, "period": win.json(), "rank_scope": "class",
		"overall": overall, "distribution": map[string]any{"below": tags["below"], "average": tags["average"], "excellent": tags["excellent"], "bands": bandOut},
		"subjects": subjects, "sections": secs}
	if pview != nil {
		pw := win.prev()
		out["comparison"] = map[string]any{"previous_period": map[string]any{"from": pw.From, "to": pw.To, "avg_pct": pview.all.avgOrNil(), "tests": pview.testCount(),
			"delta_pct": deltaOf(&view.all, &pview.all)}}
	}
	if inc["series"] {
		out["series"] = seriesOf(view.rows, 0, groupByParam(q))
	}
	needStudents := inc["students"] || wantCSV(q)
	studentRows := []map[string]any{}
	nextCursor := ""
	if needStudents {
		all.ranks()
		var pr *cdata
		if pall != nil {
			pall.ranks()
			pr = pall
		}
		build := func(s *stuInfo) map[string]any {
			row := studentJSON(s, k.pii())
			c, ri := all.stu[s.ID], all.rank(s.ID)
			row["avg_pct"], row["tag"], row["tests"], row["absent_tests"] = c.avgOrNil(), tagOrNil(c), 0, 0
			row["rank"], row["of"], row["percentile"] = nil, len(all.order), nil
			if c != nil {
				row["tests"], row["absent_tests"] = c.n, c.absent
			}
			if ri.OK {
				row["rank"], row["percentile"] = ri.Rank, ri.Pct
			}
			if pr != nil {
				pc, pri := pr.stu[s.ID], pr.rank(s.ID)
				row["delta_pct"], row["rank_delta"] = deltaOf(c, pc), nil
				if pri.OK && ri.OK {
					row["rank_delta"] = pri.Rank - ri.Rank
				}
			}
			return row
		}
		var list []*stuInfo
		seen := map[int64]bool{}
		for _, o := range all.order { // ranked students first, best to worst
			if s := roster[o.sid]; s != nil && (section == "" || strings.ToUpper(s.Section) == section) {
				list = append(list, s)
				seen[s.ID] = true
			}
		}
		var rest []*stuInfo
		for _, s := range roster {
			if s.Active && !seen[s.ID] && (section == "" || strings.ToUpper(s.Section) == section) {
				rest = append(rest, s)
			}
		}
		sort.Slice(rest, func(i, j int) bool { return rest[i].ID < rest[j].ID })
		list = append(list, rest...)
		limit, off := pageParams(q, 200, 1000)
		if wantCSV(q) {
			limit, off = len(list)+1, 0
		}
		if off > len(list) {
			off = len(list)
		}
		end := off + limit
		if end < len(list) {
			nextCursor = strconv.Itoa(end)
		} else {
			end = len(list)
		}
		for _, s := range list[off:end] {
			studentRows = append(studentRows, build(s))
		}
		out["students"] = studentRows
	}
	if wantCSV(q) {
		var tab [][]string
		for _, s := range studentRows {
			tab = append(tab, []string{cell(s["admission_no"]), cell(s["name"]), cell(s["roll_no"]), cell(s["section"]), cell(s["avg_pct"]), cell(s["rank"]), cell(s["of"]), cell(s["percentile"]), cell(s["tests"]), cell(s["delta_pct"]), cell(s["rank_delta"])})
		}
		return writeCSV(w, "class-"+class, []string{"admission_no", "name", "roll_no", "section", "avg_pct", "rank", "of", "percentile", "tests", "delta_pct", "rank_delta"}, tab)
	}
	return a.reply(w, r, pick(q, out), map[string]any{"next_cursor": nextCursor})
}

func nilIfBlank(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (a *App) v1SchoolSummary(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	q := r.URL.Query()
	win, err := parseWindow(q)
	if err != nil {
		return err
	}
	f, inc := parseFilt(q), csvSet(q.Get("include"))
	limit := k.limitList()
	cmp := !strings.EqualFold(q.Get("compare"), "none")
	rows, err := a.loadRows(limit, 0, win, f)
	if err != nil {
		return err
	}
	cur := buildCD(rows)
	var prev *cdata
	if cmp {
		pr, err := a.loadRows(limit, 0, win.prev(), f)
		if err != nil {
			return err
		}
		prev = buildCD(pr)
	}
	// active students per class, for coverage
	sq := `SELECT class_name, COUNT(*) FROM students WHERE active=1`
	var args []any
	if len(limit) > 0 {
		sq += ` AND UPPER(class_name) IN (` + placeholders(len(limit)) + `)`
		for _, c := range limit {
			args = append(args, c)
		}
	}
	sr, err := a.db.Query(sq+` GROUP BY class_name`, args...)
	if err != nil {
		return err
	}
	enrolled, totalStu := map[string]int{}, 0
	for sr.Next() {
		var c string
		var n int
		sr.Scan(&c, &n)
		enrolled[c] = n
		totalStu += n
	}
	sr.Close()
	withData := 0
	for _, c := range cur.stu {
		if c.n > 0 {
			withData++
		}
	}
	// students with data per class
	perClass := map[string]map[int64]bool{}
	for i := range rows {
		m := &rows[i]
		if m.scored {
			if perClass[m.class] == nil {
				perClass[m.class] = map[int64]bool{}
			}
			perClass[m.class][m.sid] = true
		}
	}
	byClass := []map[string]any{}
	cn := []string{}
	for c := range enrolled {
		cn = append(cn, c)
	}
	for c := range cur.cls {
		if _, ok := enrolled[c]; !ok {
			cn = append(cn, c)
		}
	}
	sort.Strings(cn)
	for _, c := range cn {
		ac := cur.cls[c]
		row := map[string]any{"class": c, "avg_pct": ac.avgOrNil(), "tag": tagOrNil(ac), "students_total": enrolled[c], "students_with_data": len(perClass[c]), "scored_marks": 0, "tests": 0, "absent_marks": 0}
		if ac != nil {
			row["scored_marks"], row["tests"], row["absent_marks"] = ac.n, len(ac.eids), ac.absent
		}
		if prev != nil {
			row["delta_pct"] = deltaOf(ac, prev.cls[c])
		}
		byClass = append(byClass, row)
	}
	bySubject := []map[string]any{}
	sn := []string{}
	for s := range cur.sub {
		sn = append(sn, s)
	}
	sort.Strings(sn)
	for _, s := range sn {
		c := cur.sub[s]
		row := map[string]any{"subject": s, "avg_pct": c.avgOrNil(), "tests": len(c.eids), "scored_marks": c.n, "std_dev": c.std(), "below_marks": c.below, "excellent_marks": c.excellent}
		if prev != nil {
			row["delta_pct"] = deltaOf(c, prev.sub[s])
		}
		bySubject = append(bySubject, row)
	}
	out := map[string]any{"scope": map[string]any{"level": "school", "classes": nilIfEmptySlice(limit)}, "period": win.json(), "rank_scope": "class",
		"overall": map[string]any{"avg_pct": cur.all.avgOrNil(), "tag": tagOrNil(&cur.all), "tests": cur.testCount(), "scored_marks": cur.all.n, "absent_marks": cur.all.absent,
			"students_total": totalStu, "students_with_data": withData},
		"by_class": byClass, "by_subject": bySubject}
	if prev != nil {
		pw := win.prev()
		out["comparison"] = map[string]any{"previous_period": map[string]any{"from": pw.From, "to": pw.To, "avg_pct": prev.all.avgOrNil(), "tests": prev.testCount(), "delta_pct": deltaOf(&cur.all, &prev.all)}}
	}
	if inc["teachers"] {
		bt := []map[string]any{}
		tn := []string{}
		for t := range cur.tchr {
			tn = append(tn, t)
		}
		sort.Strings(tn)
		for _, t := range tn {
			c := cur.tchr[t]
			row := map[string]any{"teacher": t, "avg_pct": c.avgOrNil(), "tests": len(c.eids), "scored_marks": c.n}
			if prev != nil {
				row["delta_pct"] = deltaOf(c, prev.tchr[t])
			}
			bt = append(bt, row)
		}
		out["by_teacher"] = bt
	}
	if inc["matrix"] {
		mx := []map[string]any{}
		keys := []string{}
		for kk := range cur.matrix {
			keys = append(keys, kk)
		}
		sort.Strings(keys)
		for _, kk := range keys {
			p := strings.SplitN(kk, "\x00", 2)
			mx = append(mx, map[string]any{"class": p[0], "subject": p[1], "avg_pct": cur.matrix[kk].avgOrNil(), "scored_marks": cur.matrix[kk].n})
		}
		out["matrix"] = mx
	}
	if inc["series"] {
		out["series"] = seriesOf(rows, 0, groupByParam(q))
	}
	if wantCSV(q) {
		var tab [][]string
		for _, c := range byClass {
			tab = append(tab, []string{cell(c["class"]), cell(c["avg_pct"]), cell(c["students_total"]), cell(c["students_with_data"]), cell(c["tests"]), cell(c["delta_pct"])})
		}
		return writeCSV(w, "school", []string{"class", "avg_pct", "students_total", "students_with_data", "tests", "delta_pct"}, tab)
	}
	return a.reply(w, r, pick(q, out), nil)
}

func nilIfEmptySlice(s []string) any {
	if len(s) == 0 {
		return nil
	}
	return s
}

// v1Exams lists approved tests, oldest approval first, so another system can poll for what was approved since its last visit.
func (a *App) v1Exams(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	q := r.URL.Query()
	where, args := ``, []any{}
	if f, t := q.Get("from"), q.Get("to"); f != "" || t != "" {
		win, err := parseWindow(q)
		if err != nil {
			return err
		}
		where += ` AND e.exam_date>=? AND e.exam_date<=?`
		args = append(args, win.From, win.To)
	}
	if s := q.Get("approved_since"); s != "" {
		if _, err := time.Parse(time.RFC3339, s); err != nil {
			return bad("approved_since must be an RFC 3339 time like 2026-12-20T09:30:00Z")
		}
		where += ` AND e.approved_at>?`
		args = append(args, s)
	}
	if c := strings.TrimSpace(q.Get("class")); c != "" {
		if !k.classOK(c) {
			return forbidden("This API key cannot read class " + c)
		}
		where += ` AND UPPER(e.class_name)=UPPER(?)`
		args = append(args, c)
	} else if l := k.limitList(); len(l) > 0 {
		where += ` AND UPPER(e.class_name) IN (` + placeholders(len(l)) + `)`
		for _, c := range l {
			args = append(args, c)
		}
	}
	if s := strings.ToUpper(strings.TrimSpace(q.Get("section"))); s != "" {
		where += ` AND UPPER(e.section)=?`
		args = append(args, s)
	}
	if subs := csvSet(q.Get("subject")); len(subs) > 0 {
		where += ` AND EXISTS (SELECT 1 FROM exam_subjects s WHERE s.exam_id=e.id AND LOWER(s.subject) IN (` + placeholders(len(subs)) + `))`
		for s := range subs {
			args = append(args, s)
		}
	}
	if cats := csvSet(q.Get("category")); len(cats) > 0 {
		where += ` AND (LOWER(e.category) IN (` + placeholders(len(cats)) + `) OR LOWER(e.sub_type) IN (` + placeholders(len(cats)) + `))`
		for i := 0; i < 2; i++ {
			for c := range cats {
				args = append(args, c)
			}
		}
	}
	if c := q.Get("cursor"); c != "" {
		p := strings.SplitN(c, "|", 2)
		id, _ := strconv.ParseInt(p[len(p)-1], 10, 64)
		if len(p) != 2 {
			return bad("bad cursor")
		}
		where += ` AND (e.approved_at>? OR (e.approved_at=? AND e.id>?))`
		args = append(args, p[0], p[0], id)
	}
	limit, _ := pageParams(q, 100, 500)
	rows, err := a.db.Query(`SELECT e.id,e.class_name,e.section,e.category,e.sub_type,e.exam_date,e.topic,e.max_total,e.approved_at,COALESCE(u.name,''),
			COALESCE((SELECT GROUP_CONCAT(subject,'|') FROM exam_subjects WHERE exam_id=e.id),''),
			(SELECT COUNT(*) FROM results r WHERE r.exam_id=e.id AND r.status='' AND r.total IS NOT NULL),
			(SELECT COUNT(*) FROM results r WHERE r.exam_id=e.id AND r.status='AB'),
			(SELECT AVG(r.total*100.0/e.max_total) FROM results r WHERE r.exam_id=e.id AND r.status='' AND r.total IS NOT NULL)
		FROM exams e LEFT JOIN users u ON u.id=e.owner_id WHERE e.approved_at<>''`+where+` ORDER BY e.approved_at, e.id LIMIT ?`, append(args, limit+1)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []map[string]any{}
	lastKey, next := "", ""
	for rows.Next() {
		var id int64
		var class, sec, cat, sub, date, topic, appr, teacher, subs string
		var max float64
		var scored, absent int
		var avg *float64
		if err := rows.Scan(&id, &class, &sec, &cat, &sub, &date, &topic, &max, &appr, &teacher, &subs, &scored, &absent, &avg); err != nil {
			return err
		}
		if len(list) == limit {
			next = lastKey
			break
		}
		row := map[string]any{"exam_id": id, "class": class, "section": sec, "category": cat, "test": sub, "date": date, "topic": topic, "max": max,
			"subjects": strings.Split(subs, "|"), "teacher": teacher, "approved_at": appr, "scored": scored, "absent": absent, "avg_pct": nil}
		if avg != nil {
			row["avg_pct"] = r1(*avg)
		}
		list = append(list, pick(q, row))
		lastKey = appr + "|" + strconv.FormatInt(id, 10)
	}
	if wantCSV(q) {
		var tab [][]string
		for _, e := range list {
			tab = append(tab, []string{cell(e["exam_id"]), cell(e["class"]), cell(e["section"]), cell(e["category"]), cell(e["test"]), cell(e["date"]), cell(e["max"]), cell(e["approved_at"]), cell(e["avg_pct"])})
		}
		return writeCSV(w, "exams", []string{"exam_id", "class", "section", "category", "test", "date", "max", "approved_at", "avg_pct"}, tab)
	}
	return a.reply(w, r, map[string]any{"count": len(list), "exams": list}, map[string]any{"next_cursor": next})
}

func (a *App) v1Students(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	q := r.URL.Query()
	where, args := ` WHERE 1=1`, []any{}
	if q.Get("active") != "all" {
		where += ` AND active=1`
	}
	if c := strings.TrimSpace(q.Get("class")); c != "" {
		if !k.classOK(c) {
			return forbidden("This API key cannot read class " + c)
		}
		where += ` AND UPPER(class_name)=UPPER(?)`
		args = append(args, c)
	} else if l := k.limitList(); len(l) > 0 {
		where += ` AND UPPER(class_name) IN (` + placeholders(len(l)) + `)`
		for _, c := range l {
			args = append(args, c)
		}
	}
	if s := strings.ToUpper(strings.TrimSpace(q.Get("section"))); s != "" {
		where += ` AND UPPER(section)=?`
		args = append(args, s)
	}
	if s := strings.TrimSpace(q.Get("q")); s != "" {
		like := "%" + strings.ToLower(s) + "%"
		if k.pii() {
			where += ` AND (LOWER(name) LIKE ? OR LOWER(admission_no) LIKE ?)`
			args = append(args, like, like)
		} else {
			where += ` AND LOWER(admission_no) LIKE ?`
			args = append(args, like)
		}
	}
	cur, _ := strconv.ParseInt(q.Get("cursor"), 10, 64)
	where += ` AND id>?`
	args = append(args, cur)
	limit, _ := pageParams(q, 200, 1000)
	rows, err := a.db.Query(`SELECT `+stuCols+` FROM students`+where+` ORDER BY id LIMIT ?`, append(args, limit+1)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []map[string]any{}
	var lastID int64
	next := ""
	for rows.Next() {
		s, err := scanStu(rows)
		if err != nil {
			return err
		}
		if len(list) == limit {
			next = strconv.FormatInt(lastID, 10)
			break
		}
		m := studentJSON(s, k.pii())
		m["active"] = s.Active
		list = append(list, pick(q, m))
		lastID = s.ID
	}
	if wantCSV(q) {
		var tab [][]string
		for _, s := range list {
			tab = append(tab, []string{cell(s["admission_no"]), cell(s["name"]), cell(s["roll_no"]), cell(s["class"]), cell(s["section"]), cell(s["father_name"]), cell(s["father_mobile"]), cell(s["mother_name"]), cell(s["mother_mobile"])})
		}
		return writeCSV(w, "students", []string{"admission_no", "name", "roll_no", "class", "section", "father_name", "father_mobile", "mother_name", "mother_mobile"}, tab)
	}
	return a.reply(w, r, map[string]any{"count": len(list), "students": list}, map[string]any{"next_cursor": next})
}

// ---------- one-click parent links ----------
//
// Deliberately simple: the link is the app address plus the admission number (https://host/#/l/<admission_no>).
// Opening it signs the parent in to their child's weekly report, every time, with no expiry. There is nothing
// to rotate or revoke. The sign-in attempt brake (30 per 10 minutes per address) is the only guard against guessing.

func publicBase(r *http.Request) string {
	if p := strings.TrimRight(os.Getenv("PUBLIC_URL"), "/"); p != "" {
		return p
	}
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func (a *App) v1LinkCreate(w http.ResponseWriter, r *http.Request, k *apiKey) error {
	var in struct {
		Admission string `json:"admission_no"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	st, err := a.studentByAdm(in.Admission)
	if err != nil {
		return err
	}
	if !k.classOK(st.Class) {
		return forbidden("This API key cannot read class " + st.Class)
	}
	return a.reply(w, r, map[string]any{"url": publicBase(r) + "/#/l/" + url.PathEscape(normAdm(st.Adm)), "student": studentJSON(st, k.pii())}, nil)
}

// parentLinkExchange signs a parent in from a link: the same session the admission-number sign-in makes.
func (a *App) parentLinkExchange(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-Requested-With") != "rea" {
		writeErr(w, forbidden("missing CSRF header"))
		return
	}
	var in struct {
		Admission string `json:"admission_no"`
	}
	if err := decode(r, &in); err != nil {
		writeErr(w, err)
		return
	}
	if !allowTry(r) {
		writeErr(w, &apiErr{Code: 429, Msg: "Too many tries. Please wait a few minutes."})
		return
	}
	adm, _ := url.PathUnescape(in.Admission)
	st, err := a.studentByAdm(adm)
	if err != nil {
		writeErr(w, &apiErr{Code: 401, Msg: "This link does not match a student. Sign in with the admission number instead."})
		return
	}
	if err := a.startParentSession(w, st.ID); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

// ---------- admin: manage keys ----------

func (a *App) apiV1Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/whoami", a.v1("", a.v1WhoAmI))
	mux.HandleFunc("GET /v1/students", a.v1("students:read", a.v1Students))
	mux.HandleFunc("GET /v1/students/{adm}/marks", a.v1("marks:read", a.v1StudentMarks))
	mux.HandleFunc("GET /v1/students/{adm}/summary", a.v1("analytics:read", a.v1StudentSummary))
	mux.HandleFunc("GET /v1/classes/{class}/marks", a.v1("marks:read", a.v1ClassMarks))
	mux.HandleFunc("GET /v1/classes/{class}/summary", a.v1("analytics:read", a.v1ClassSummary))
	mux.HandleFunc("GET /v1/school/summary", a.v1("analytics:read", a.v1SchoolSummary))
	mux.HandleFunc("GET /v1/exams", a.v1("marks:read", a.v1Exams))
	mux.HandleFunc("POST /v1/links", a.v1("links:create", a.v1LinkCreate))
	mux.HandleFunc("POST /api/parent/link", a.parentLinkExchange)
	a.insightRoutes(mux)
	// public documentation: no key needed, nothing secret in it
	serve := func(file, ctype string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			b, err := webFS.ReadFile(file)
			if err != nil {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Cache-Control", "no-cache")
			w.Write(b)
		}
	}
	mux.HandleFunc("GET /api/docs", serve("web/api-docs.html", "text/html; charset=utf-8"))
	mux.HandleFunc("GET /api/docs/openapi.json", serve("web/openapi.json", "application/json"))

	mux.HandleFunc("GET /api/admin/api-keys", a.wrap("admin", a.adminKeyList))
	mux.HandleFunc("POST /api/admin/api-keys", a.wrap("admin", a.adminKeyCreate))
	mux.HandleFunc("PUT /api/admin/api-keys/{id}", a.wrap("admin", a.adminKeyUpdate))
	mux.HandleFunc("POST /api/admin/api-keys/{id}/revoke", a.wrap("admin", a.adminKeyRevoke))
	mux.HandleFunc("GET /api/admin/api-keys/{id}/audit", a.wrap("admin", a.adminKeyAudit))
}

func (a *App) adminKeyList(w http.ResponseWriter, r *http.Request, u *User) error {
	day := time.Now().UTC().Add(-24 * time.Hour).Format(time.RFC3339)
	rows, err := a.db.Query(`SELECT k.id,k.name,k.prefix,k.scopes,k.class_limit,k.rate_per_min,k.created_by,k.created_at,k.last_used_at,k.revoked_at,
		(SELECT COUNT(*) FROM api_audit WHERE key_id=k.id AND ts>=?),(SELECT COUNT(*) FROM api_audit WHERE key_id=k.id AND ts>=? AND status>=400)
		FROM api_keys k ORDER BY k.id DESC`, day, day)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id int64
		var rate, calls, errs int
		var name, prefix, scopes, classes, by, created, used, revoked string
		rows.Scan(&id, &name, &prefix, &scopes, &classes, &rate, &by, &created, &used, &revoked, &calls, &errs)
		out = append(out, map[string]any{"id": id, "name": name, "prefix": prefix, "scopes": splitNonEmpty(scopes), "classes": splitNonEmpty(classes), "rate_per_min": rate,
			"created_by": by, "created_at": created, "last_used_at": used, "revoked_at": revoked, "calls_24h": calls, "errors_24h": errs})
	}
	writeJSON(w, 200, map[string]any{"keys": out, "scopes": apiScopes})
	return nil
}

func splitNonEmpty(s string) []string {
	out := []string{}
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func (a *App) adminKeyCreate(w http.ResponseWriter, r *http.Request, u *User) error {
	var in struct {
		Name    string   `json:"name"`
		Scopes  []string `json:"scopes"`
		Classes []string `json:"classes"`
		Rate    int      `json:"rate_per_min"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || len(in.Name) > 60 {
		return bad("Give the key a name (up to 60 characters), for example the app that will use it")
	}
	valid := map[string]bool{}
	for _, s := range apiScopes {
		valid[s] = true
	}
	var scopes []string
	for _, s := range in.Scopes {
		if !valid[s] {
			return bad("Unknown scope " + s)
		}
		scopes = append(scopes, s)
	}
	if len(scopes) == 0 {
		return bad("Pick at least one scope")
	}
	var classes []string
	for _, c := range in.Classes {
		if c = strings.TrimSpace(c); c != "" {
			classes = append(classes, c)
		}
	}
	if in.Rate == 0 {
		in.Rate = 120
	}
	if in.Rate < 10 || in.Rate > 6000 {
		return bad("Rate limit must be between 10 and 6000 calls a minute")
	}
	key := "upk_live_" + randHex(24)
	res, err := a.db.Exec(`INSERT INTO api_keys(name,prefix,key_hash,scopes,class_limit,rate_per_min,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		in.Name, key[:13], sha(key), strings.Join(scopes, ","), strings.Join(classes, ","), in.Rate, u.Name, nowStr())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	writeJSON(w, 200, map[string]any{"id": id, "key": key, "note": "This is the only time the full key is shown."})
	return nil
}

func (a *App) adminKeyRevoke(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	res, err := a.db.Exec(`UPDATE api_keys SET revoked_at=? WHERE id=? AND revoked_at=''`, nowStr(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return notFound("No active key with that id")
	}
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *App) adminKeyAudit(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	rows, err := a.db.Query(`SELECT ts,method,path,status,bytes,ms FROM api_audit WHERE key_id=? ORDER BY id DESC LIMIT 100`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var ts, method, path string
		var status, size, ms int
		rows.Scan(&ts, &method, &path, &status, &size, &ms)
		out = append(out, map[string]any{"ts": ts, "method": method, "path": path, "status": status, "bytes": size, "ms": ms})
	}
	writeJSON(w, 200, map[string]any{"calls": out})
	return nil
}

// adminKeyUpdate changes the rate limit and/or class limit of a live key without replacing it.
func (a *App) adminKeyUpdate(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	var in struct {
		Rate    *int      `json:"rate_per_min"`
		Classes *[]string `json:"classes"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	if in.Rate == nil && in.Classes == nil {
		return bad("Nothing to change")
	}
	if in.Rate != nil {
		if *in.Rate < 10 || *in.Rate > 6000 {
			return bad("Rate limit must be between 10 and 6000 calls a minute")
		}
		if res, err := a.db.Exec(`UPDATE api_keys SET rate_per_min=? WHERE id=? AND revoked_at=''`, *in.Rate, id); err != nil {
			return err
		} else if n, _ := res.RowsAffected(); n == 0 {
			return notFound("No active key with that id")
		}
	}
	if in.Classes != nil {
		var cl []string
		for _, c := range *in.Classes {
			if c = strings.TrimSpace(c); c != "" {
				cl = append(cl, c)
			}
		}
		if _, err := a.db.Exec(`UPDATE api_keys SET class_limit=? WHERE id=? AND revoked_at=''`, strings.Join(cl, ","), id); err != nil {
			return err
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}
