package main

// Insights: teacher effectiveness, marking turnaround, test quality, subject effectiveness per class and parent
// engagement. One engine feeds three doors: /v1/insights/* (API key), /api/admin/insights/* (admin portal) and
// /api/insights/me (a teacher's own numbers). All of it reads approved tests only.
//
// How the numbers are made (also published at /api/docs):
//   - value_add is the points a student scores in a teacher's subject above (+) or below (-) that same student's average in
//     all their OTHER subjects. Averaged over the teacher's marks, it cancels out strong or weak classes.
//   - vs_class is the teacher's average minus the average of every section of that class in the same subject.
//   - Either is "reliable" only from 30 scored marks; below that the verdict is "too_few_marks".
//   - Test quality looks at one sheet (a test in one subject): average, spread, zeros, full marks, absences and
//     discrimination (how well the sheet agrees with the students' marks everywhere else).

import (
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	vaAbove        = 3.0  // value_add at or above this: "above"
	vaBelow        = -3.0 // at or below: "below"
	minReliable    = 30   // scored marks before effectiveness is judged
	lockTargetDays = 2.0  // a test should be locked within this many days of its date
	tooEasyAvg     = 85.0
	tooHardAvg     = 35.0
	lowSpreadStd   = 7.0
	weakDisc       = 0.2
	manyZerosPct   = 10.0
	highAbsentPct  = 25.0
)

func median(v []float64) any {
	if len(v) == 0 {
		return nil
	}
	c := append([]float64(nil), v...)
	sort.Float64s(c)
	if n := len(c); n%2 == 1 {
		return r1(c[n/2])
	} else {
		return r1((c[n/2-1] + c[n/2]) / 2)
	}
}

func meanOrNil(v []float64) any {
	if len(v) == 0 {
		return nil
	}
	s := 0.0
	for _, x := range v {
		s += x
	}
	return r1(s / float64(len(v)))
}

// ---------- teacher effectiveness ----------

type tAgg struct {
	id           int64
	name         string
	a            acc
	vsSum, vaSum float64
	vsN, vaN     int
	studs        map[int64]bool
	assign       map[string]bool
}

func teacherAgg(cd *cdata) map[int64]*tAgg {
	out := map[int64]*tAgg{}
	for i := range cd.rows {
		m := &cd.rows[i]
		t := out[m.owner]
		if t == nil {
			t = &tAgg{id: m.owner, name: m.teacher, studs: map[int64]bool{}, assign: map[string]bool{}}
			out[m.owner] = t
		}
		t.a.add(m)
		t.assign[groupLabel(m.class, m.section)+" "+m.subject] = true
		if !m.scored {
			continue
		}
		t.studs[m.sid] = true
		if base := cd.matrix[m.class+"\x00"+m.subject]; base != nil && base.n > 0 {
			t.vsSum += m.pct - base.sum/float64(base.n)
			t.vsN++
		}
		if va, ok := cd.valueAdd(m); ok {
			t.vaSum += va
			t.vaN++
		}
	}
	return out
}

// valueAdd: this mark minus the student's average in their other subjects.
func (cd *cdata) valueAdd(m *mrow) (float64, bool) {
	stu, sub := cd.stu[m.sid], cd.stuSub[m.sid][m.subject]
	if stu == nil || sub == nil {
		return 0, false
	}
	n := stu.n - sub.n
	if n <= 0 {
		return 0, false
	}
	return m.pct - (stu.sum-sub.sum)/float64(n), true
}

func (t *tAgg) vs() any {
	if t.vsN == 0 {
		return nil
	}
	return r1(t.vsSum / float64(t.vsN))
}
func (t *tAgg) va() any {
	if t.vaN == 0 {
		return nil
	}
	return r1(t.vaSum / float64(t.vaN))
}

func verdictOf(n int, va float64, has bool) string {
	switch {
	case n < minReliable || !has:
		return "too_few_marks"
	case va >= vaAbove:
		return "above"
	case va <= vaBelow:
		return "below"
	}
	return "typical"
}

func floatOf(v any) (float64, bool) {
	f, ok := v.(float64)
	return f, ok
}

func subAny(cur, prev any) any {
	c, ok1 := floatOf(cur)
	p, ok2 := floatOf(prev)
	if !ok1 || !ok2 {
		return nil
	}
	return r1(c - p)
}

// ---------- marking turnaround ----------

type turn struct {
	name                 string
	tests, locked        int
	lockDays, approveHrs []float64
	onTime               int
	pendingApproval      int
	openDrafts, stale    int
}

func (a *App) turnaround(classes []string, win window) (map[int64]*turn, error) {
	q := `SELECT e.owner_id, COALESCE(u.name,''), e.status, e.exam_date, e.created_at, COALESCE(e.locked_at,''), e.approved_at FROM exams e LEFT JOIN users u ON u.id=e.owner_id
		WHERE e.exam_date>=? AND e.exam_date<=?`
	args := []any{win.From, win.To}
	if len(classes) > 0 {
		q += ` AND UPPER(e.class_name) IN (` + placeholders(len(classes)) + `)`
		for _, c := range classes {
			args = append(args, strings.ToUpper(c))
		}
	}
	rows, err := a.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]*turn{}
	staleCut := time.Now().AddDate(0, 0, -3).Format(dayFmt)
	for rows.Next() {
		var owner int64
		var name, status, date, created, locked, approved string
		if err := rows.Scan(&owner, &name, &status, &date, &created, &locked, &approved); err != nil {
			return nil, err
		}
		t := out[owner]
		if t == nil {
			t = &turn{name: name}
			out[owner] = t
		}
		t.tests++
		if status == "draft" {
			t.openDrafts++
			if date <= staleCut {
				t.stale++
			}
			continue
		}
		lt, e1 := time.Parse(time.RFC3339, locked)
		d0, e2 := time.ParseInLocation(dayFmt, date, time.Local)
		if e1 == nil && e2 == nil {
			t.locked++
			days := lt.Sub(d0).Hours() / 24
			if days < 0 {
				days = 0
			}
			t.lockDays = append(t.lockDays, days)
			if days <= lockTargetDays {
				t.onTime++
			}
			if at, err := time.Parse(time.RFC3339, approved); err == nil {
				if h := at.Sub(lt).Hours(); h >= 0 {
					t.approveHrs = append(t.approveHrs, h)
				}
			} else {
				t.pendingApproval++
			}
		}
	}
	return out, rows.Err()
}

func (t *turn) json() map[string]any {
	m := map[string]any{"tests": 0, "locked": 0, "median_days_to_lock": nil, "avg_days_to_lock": nil, "on_time_pct": nil, "target_days": lockTargetDays,
		"median_hours_waiting_for_admin": nil, "pending_approval": 0, "open_drafts": 0, "stale_drafts": 0}
	if t == nil {
		return m
	}
	m["tests"], m["locked"], m["pending_approval"], m["open_drafts"], m["stale_drafts"] = t.tests, t.locked, t.pendingApproval, t.openDrafts, t.stale
	m["median_days_to_lock"], m["avg_days_to_lock"] = median(t.lockDays), meanOrNil(t.lockDays)
	m["median_hours_waiting_for_admin"] = median(t.approveHrs)
	if t.locked > 0 {
		m["on_time_pct"] = r1(float64(t.onTime) / float64(t.locked) * 100)
	}
	return m
}

// ---------- test quality ----------

type sheet struct {
	eid                               int64
	owner                             int64
	class, section, subject, category string
	subType, date, teacher            string
	max                               float64
	pcts                              []float64
	sids                              []int64
	absent                            int
}

func sheetsOf(cd *cdata) []*sheet {
	type key struct {
		eid int64
		sub string
	}
	idx := map[key]*sheet{}
	var out []*sheet
	for i := range cd.rows {
		m := &cd.rows[i]
		k := key{m.eid, m.subject}
		s := idx[k]
		if s == nil {
			s = &sheet{eid: m.eid, owner: m.owner, class: m.class, section: m.section, subject: m.subject, category: m.category, subType: m.subType, date: m.date, teacher: m.teacher, max: m.max}
			idx[k] = s
			out = append(out, s)
		}
		if m.scored {
			s.pcts = append(s.pcts, m.pct)
			s.sids = append(s.sids, m.sid)
		} else if m.status == "AB" {
			s.absent++
		}
	}
	return out
}

func pearson(x, y []float64) (float64, bool) {
	n := float64(len(x))
	if n < 8 {
		return 0, false
	}
	var sx, sy, sxx, syy, sxy float64
	for i := range x {
		sx += x[i]
		sy += y[i]
		sxx += x[i] * x[i]
		syy += y[i] * y[i]
		sxy += x[i] * y[i]
	}
	den := math.Sqrt((n*sxx - sx*sx) * (n*syy - sy*sy))
	if den == 0 {
		return 0, false
	}
	return (n*sxy - sx*sy) / den, true
}

func (s *sheet) quality(cd *cdata) map[string]any {
	n := len(s.pcts)
	m := map[string]any{"exam_id": s.eid, "class": s.class, "section": s.section, "subject": s.subject, "category": s.category, "test": s.subType, "date": s.date,
		"teacher": s.teacher, "max": s.max, "scored": n, "absent": s.absent, "avg_pct": nil, "median_pct": nil, "std_dev": nil, "zeros_pct": nil, "full_marks_pct": nil,
		"discrimination": nil}
	flags := []string{}
	if n > 0 {
		var sum, sq float64
		zeros, full := 0, 0
		for _, p := range s.pcts {
			sum += p
			sq += p * p
			if p <= 0 {
				zeros++
			}
			if p >= 100 {
				full++
			}
		}
		mean := sum / float64(n)
		std := math.Sqrt(math.Max(0, sq/float64(n)-mean*mean))
		m["avg_pct"], m["median_pct"], m["std_dev"] = r1(mean), median(s.pcts), r1(std)
		m["zeros_pct"], m["full_marks_pct"] = r1(float64(zeros)/float64(n)*100), r1(float64(full)/float64(n)*100)
		// discrimination: do students who do well here do well everywhere else?
		var xs, ys []float64
		for i, sid := range s.sids {
			if st := cd.stu[sid]; st != nil && st.n >= 2 {
				xs = append(xs, s.pcts[i])
				ys = append(ys, (st.sum-s.pcts[i])/float64(st.n-1))
			}
		}
		disc, hasDisc := pearson(xs, ys)
		if hasDisc {
			m["discrimination"] = math.Round(disc*100) / 100
		}
		if n >= 5 {
			switch {
			case mean >= tooEasyAvg:
				flags = append(flags, "too_easy")
			case mean < tooHardAvg:
				flags = append(flags, "too_hard")
			}
		}
		if n >= 10 && std < lowSpreadStd {
			flags = append(flags, "low_spread")
		}
		if hasDisc && n >= 15 && disc < weakDisc {
			flags = append(flags, "weak_discrimination")
		}
		if float64(zeros)/float64(n)*100 >= manyZerosPct && n >= 10 {
			flags = append(flags, "many_zeros")
		}
	}
	if tot := n + s.absent; tot >= 10 && float64(s.absent)/float64(tot)*100 >= highAbsentPct {
		flags = append(flags, "high_absence")
	}
	m["flags"] = flags
	m["verdict"] = "ok"
	if len(flags) > 0 {
		m["verdict"] = "review"
	}
	return m
}

// ---------- teachers ----------

func (a *App) insightTeachers(classes []string, win window, f filt, only int64, cmp bool, withTests bool) (map[string]any, error) {
	rows, err := a.loadRows(classes, 0, win, f)
	if err != nil {
		return nil, err
	}
	cd := buildCD(rows)
	agg := teacherAgg(cd)
	turns, err := a.turnaround(classes, win)
	if err != nil {
		return nil, err
	}
	var pagg map[int64]*tAgg
	if cmp {
		pr, err := a.loadRows(classes, 0, win.prev(), f)
		if err != nil {
			return nil, err
		}
		pagg = teacherAgg(buildCD(pr))
	}
	type tq struct {
		tests, flagged, easy, hard, spread, weak int
		stds, discs, means                       []float64
	}
	quality := map[int64]*tq{}
	var sheetOut []map[string]any
	schoolFlagged := 0
	sheets := sheetsOf(cd)
	for _, sh := range sheets {
		q := sh.quality(cd)
		t := quality[sh.owner]
		if t == nil {
			t = &tq{}
			quality[sh.owner] = t
		}
		t.tests++
		if v, ok := floatOf(q["avg_pct"]); ok {
			t.means = append(t.means, v)
		}
		if v, ok := floatOf(q["std_dev"]); ok {
			t.stds = append(t.stds, v)
		}
		if v, ok := floatOf(q["discrimination"]); ok {
			t.discs = append(t.discs, v)
		}
		for _, fl := range q["flags"].([]string) {
			switch fl {
			case "too_easy":
				t.easy++
			case "too_hard":
				t.hard++
			case "low_spread":
				t.spread++
			case "weak_discrimination":
				t.weak++
			}
		}
		if q["verdict"] == "review" {
			t.flagged++
			schoolFlagged++
		}
		if only == 0 || sh.owner == only {
			sheetOut = append(sheetOut, q)
		}
	}
	ids := map[int64]bool{}
	for id := range agg {
		ids[id] = true
	}
	for id := range turns {
		ids[id] = true
	}
	list := []map[string]any{}
	for id := range ids {
		if only != 0 && id != only {
			continue
		}
		t := agg[id]
		name := ""
		if t != nil {
			name = t.name
		} else if tu := turns[id]; tu != nil {
			name = tu.name
		}
		eff := map[string]any{"avg_pct": nil, "vs_class_pct": nil, "value_add_pts": nil, "scored_marks": 0, "tests": 0, "students": 0, "verdict": "too_few_marks", "min_marks": minReliable}
		var assign []string
		if t != nil {
			va, hasVA := floatOf(t.va())
			eff["avg_pct"], eff["vs_class_pct"], eff["value_add_pts"] = t.a.avgOrNil(), t.vs(), t.va()
			eff["scored_marks"], eff["tests"], eff["students"] = t.a.n, len(t.a.eids), len(t.studs)
			eff["verdict"] = verdictOf(t.a.n, va, hasVA)
			for k := range t.assign {
				assign = append(assign, k)
			}
			sort.Strings(assign)
			if pagg != nil {
				if p := pagg[id]; p != nil {
					eff["delta_avg_pct"], eff["delta_value_add_pts"] = subAny(t.a.avgOrNil(), p.a.avgOrNil()), subAny(t.va(), p.va())
				} else {
					eff["delta_avg_pct"], eff["delta_value_add_pts"] = nil, nil
				}
			}
		}
		tqo := map[string]any{"tests": 0, "flagged": 0, "too_easy": 0, "too_hard": 0, "low_spread": 0, "weak_discrimination": 0, "avg_std_dev": nil, "avg_discrimination": nil}
		if q := quality[id]; q != nil {
			tqo["tests"], tqo["flagged"], tqo["too_easy"], tqo["too_hard"], tqo["low_spread"], tqo["weak_discrimination"] = q.tests, q.flagged, q.easy, q.hard, q.spread, q.weak
			tqo["avg_std_dev"] = meanOrNil(q.stds)
			if len(q.discs) > 0 {
				s := 0.0
				for _, d := range q.discs {
					s += d
				}
				tqo["avg_discrimination"] = math.Round(s/float64(len(q.discs))*100) / 100
			}
		}
		list = append(list, map[string]any{"teacher_id": id, "teacher": name, "assignments": assign, "effectiveness": eff, "turnaround": turns[id].json(), "test_quality": tqo})
	}
	sort.Slice(list, func(i, j int) bool { return list[i]["teacher"].(string) < list[j]["teacher"].(string) })
	allLock := []float64{}
	nTests := 0
	for _, t := range turns {
		allLock = append(allLock, t.lockDays...)
		nTests += t.tests
	}
	out := map[string]any{"period": win.json(), "school": map[string]any{"avg_pct": cd.all.avgOrNil(), "tests": cd.testCount(), "median_days_to_lock": median(allLock), "sheets": len(sheets), "sheets_to_review": schoolFlagged},
		"teachers": list, "rules": insightRules()}
	if cmp {
		pw := win.prev()
		out["comparison"] = map[string]any{"previous_period": map[string]any{"from": pw.From, "to": pw.To}}
	}
	if withTests {
		sort.SliceStable(sheetOut, func(i, j int) bool {
			ri, rj := sheetOut[i]["verdict"] == "review", sheetOut[j]["verdict"] == "review"
			if ri != rj {
				return ri
			}
			return sheetOut[i]["date"].(string) > sheetOut[j]["date"].(string)
		})
		out["tests"] = sheetOut
	}
	return out, nil
}

func insightRules() map[string]any {
	return map[string]any{"effectiveness_min_marks": minReliable, "value_add_above": vaAbove, "value_add_below": vaBelow, "lock_target_days": lockTargetDays,
		"too_easy_avg_pct": tooEasyAvg, "too_hard_avg_pct": tooHardAvg, "low_spread_std_dev": lowSpreadStd, "weak_discrimination": weakDisc, "many_zeros_pct": manyZerosPct, "high_absence_pct": highAbsentPct}
}

// ---------- test quality list ----------

func (a *App) insightTests(classes []string, win window, f filt, only int64, flag string, limit int) (map[string]any, error) {
	rows, err := a.loadRows(classes, 0, win, f)
	if err != nil {
		return nil, err
	}
	cd := buildCD(rows)
	list := []map[string]any{}
	review := 0
	for _, sh := range sheetsOf(cd) {
		if only != 0 && sh.owner != only {
			continue
		}
		q := sh.quality(cd)
		if q["verdict"] == "review" {
			review++
		}
		if flag != "" {
			has := false
			for _, fl := range q["flags"].([]string) {
				if fl == flag {
					has = true
				}
			}
			if !has {
				continue
			}
		}
		list = append(list, q)
	}
	sort.SliceStable(list, func(i, j int) bool {
		ri, rj := list[i]["verdict"] == "review", list[j]["verdict"] == "review"
		if ri != rj {
			return ri
		}
		return list[i]["date"].(string) > list[j]["date"].(string)
	})
	total := len(list)
	if limit > 0 && len(list) > limit {
		list = list[:limit]
	}
	return map[string]any{"period": win.json(), "sheets": total, "to_review": review, "tests": list, "rules": insightRules()}, nil
}

// ---------- classes: subject effectiveness + parent engagement ----------

type engStat struct {
	sent, seen, students, signedIn, neverSeen int
	weeks                                     map[string][2]int
}

func (a *App) engagement(classes []string, win window) (map[string]*engStat, error) {
	from, _ := time.ParseInLocation(dayFmt, win.From, time.Local)
	wkFrom := from.AddDate(0, 0, -6).Format(dayFmt)
	q := `SELECT w.class_name, w.week,
		(SELECT COUNT(*) FROM students s WHERE s.class_name=w.class_name AND s.section=w.section AND s.active=1),
		(SELECT COUNT(*) FROM report_seen rs JOIN students s ON s.id=rs.student_id WHERE s.class_name=w.class_name AND s.section=w.section AND s.active=1 AND rs.week=w.week)
		FROM weekly_reports w WHERE w.week>=? AND w.week<=?`
	args := []any{wkFrom, win.To}
	if len(classes) > 0 {
		q += ` AND UPPER(w.class_name) IN (` + placeholders(len(classes)) + `)`
		for _, c := range classes {
			args = append(args, strings.ToUpper(c))
		}
	}
	rows, err := a.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	out := map[string]*engStat{}
	get := func(c string) *engStat {
		e := out[c]
		if e == nil {
			e = &engStat{weeks: map[string][2]int{}}
			out[c] = e
		}
		return e
	}
	for rows.Next() {
		var c, week string
		var students, seen int
		rows.Scan(&c, &week, &students, &seen)
		e := get(c)
		e.sent += students
		e.seen += seen
		wk := e.weeks[week]
		e.weeks[week] = [2]int{wk[0] + students, wk[1] + seen}
	}
	rows.Close()
	// classes with no weekly report yet still report their families and sign-ins
	cq := `SELECT DISTINCT class_name FROM students WHERE active=1`
	var cargs []any
	if len(classes) > 0 {
		cq += ` AND UPPER(class_name) IN (` + placeholders(len(classes)) + `)`
		for _, c := range classes {
			cargs = append(cargs, strings.ToUpper(c))
		}
	}
	if cr, err := a.db.Query(cq, cargs...); err == nil {
		var names []string
		for cr.Next() {
			var c string
			cr.Scan(&c)
			names = append(names, c)
		}
		cr.Close()
		for _, c := range names {
			get(c)
		}
	}
	for c, e := range out {
		a.db.QueryRow(`SELECT COUNT(*) FROM students WHERE class_name=? AND active=1`, c).Scan(&e.students)
		a.db.QueryRow(`SELECT COUNT(DISTINCT p.student_id) FROM parent_sessions p JOIN students s ON s.id=p.student_id WHERE s.class_name=? AND s.active=1 AND p.expires_at>?`, c, nowStr()).Scan(&e.signedIn)
		a.db.QueryRow(`SELECT COUNT(*) FROM students s WHERE s.class_name=? AND s.active=1 AND NOT EXISTS (SELECT 1 FROM report_seen rs WHERE rs.student_id=s.id AND rs.week>=? AND rs.week<=?)`, c, wkFrom, win.To).Scan(&e.neverSeen)
		if e.sent == 0 {
			e.neverSeen = 0 // nothing was sent, so nobody has missed anything
		}
	}
	return out, nil
}

func (e *engStat) json(prev *engStat) map[string]any {
	m := map[string]any{"reports_sent": 0, "reports_seen": 0, "seen_pct": nil, "students": 0, "parents_signed_in_30d": 0, "students_never_seen": 0, "weeks": []map[string]any{}, "delta_pct": nil}
	if e == nil {
		return m
	}
	m["reports_sent"], m["reports_seen"], m["students"], m["parents_signed_in_30d"], m["students_never_seen"] = e.sent, e.seen, e.students, e.signedIn, e.neverSeen
	if e.sent > 0 {
		m["seen_pct"] = r1(float64(e.seen) / float64(e.sent) * 100)
	}
	ws := make([]string, 0, len(e.weeks))
	for w := range e.weeks {
		ws = append(ws, w)
	}
	sort.Strings(ws)
	weeks := []map[string]any{}
	for _, w := range ws {
		v := e.weeks[w]
		row := map[string]any{"week": w, "sent": v[0], "seen": v[1], "seen_pct": nil}
		if v[0] > 0 {
			row["seen_pct"] = r1(float64(v[1]) / float64(v[0]) * 100)
		}
		weeks = append(weeks, row)
	}
	m["weeks"] = weeks
	if prev != nil && prev.sent > 0 && e.sent > 0 {
		m["delta_pct"] = r1(float64(e.seen)/float64(e.sent)*100 - float64(prev.seen)/float64(prev.sent)*100)
	}
	return m
}

func (a *App) subjectEffect(cd, prev *cdata, class string) []map[string]any {
	names := []string{}
	for s := range cd.sub {
		names = append(names, s)
	}
	sort.Strings(names)
	out := []map[string]any{}
	for _, s := range names {
		c := cd.sub[s]
		var vaSum float64
		var vaN int
		teachers, secs := map[string]bool{}, map[string]*acc{}
		secTeacher := map[string]string{}
		for i := range cd.rows {
			m := &cd.rows[i]
			if m.subject != s {
				continue
			}
			if m.teacher != "" {
				teachers[m.teacher] = true
				secTeacher[m.section] = m.teacher
			}
			getAcc(secs, m.section).add(m)
			if m.scored {
				if va, ok := cd.valueAdd(m); ok {
					vaSum += va
					vaN++
				}
			}
		}
		row := map[string]any{"subject": s, "avg_pct": c.avgOrNil(), "scored_marks": c.n, "tests": len(c.eids), "vs_class_pct": nil, "value_add_pts": nil, "section_gap_pts": nil}
		if cd.all.n > 0 && c.n > 0 {
			row["vs_class_pct"] = r1(c.sum/float64(c.n) - cd.all.sum/float64(cd.all.n))
		}
		if vaN > 0 {
			row["value_add_pts"] = r1(vaSum / float64(vaN))
		}
		tn := []string{}
		for t := range teachers {
			tn = append(tn, t)
		}
		sort.Strings(tn)
		row["teachers"] = tn
		sn := []string{}
		for sec := range secs {
			sn = append(sn, sec)
		}
		sort.Strings(sn)
		sections := []map[string]any{}
		lo, hi := 101.0, -1.0
		for _, sec := range sn {
			ac := secs[sec]
			sections = append(sections, map[string]any{"section": sec, "avg_pct": ac.avgOrNil(), "teacher": nilIfBlank(secTeacher[sec])})
			if ac.n > 0 {
				v := ac.sum / float64(ac.n)
				lo, hi = math.Min(lo, v), math.Max(hi, v)
			}
		}
		row["sections"] = sections
		if hi >= 0 && len(sections) > 1 {
			row["section_gap_pts"] = r1(hi - lo)
		}
		if prev != nil {
			row["delta_pct"] = deltaOf(c, prev.sub[s])
		}
		verdict := "typical"
		if va, ok := floatOf(row["value_add_pts"]); !ok || c.n < minReliable {
			verdict = "too_few_marks"
		} else if va >= vaAbove {
			verdict = "above"
		} else if va <= vaBelow {
			verdict = "below"
		}
		row["verdict"] = verdict
		out = append(out, row)
	}
	return out
}

// insightClasses returns, for every class (or the given ones), subject effectiveness and parent engagement.
func (a *App) insightClasses(classes []string, win window, f filt, cmp bool) (map[string]any, error) {
	rows, err := a.loadRows(classes, 0, win, f)
	if err != nil {
		return nil, err
	}
	split := func(rows []mrow) map[string]*cdata {
		by := map[string][]mrow{}
		for _, m := range rows {
			by[m.class] = append(by[m.class], m)
		}
		out := map[string]*cdata{}
		for c, r := range by {
			out[c] = buildCD(r)
		}
		return out
	}
	cur := split(rows)
	var prev map[string]*cdata
	var peng map[string]*engStat
	if cmp {
		pr, err := a.loadRows(classes, 0, win.prev(), f)
		if err != nil {
			return nil, err
		}
		prev = split(pr)
		if peng, err = a.engagement(classes, win.prev()); err != nil {
			return nil, err
		}
	}
	eng, err := a.engagement(classes, win)
	if err != nil {
		return nil, err
	}
	names := map[string]bool{}
	for c := range cur {
		names[c] = true
	}
	for c := range eng {
		names[c] = true
	}
	cn := []string{}
	for c := range names {
		cn = append(cn, c)
	}
	sort.Strings(cn)
	list := []map[string]any{}
	for _, c := range cn {
		var p *cdata
		if prev != nil {
			p = prev[c]
		}
		row := map[string]any{"class": c, "avg_pct": nil, "subjects": []map[string]any{}, "engagement": eng[c].json(peng[c])}
		if cd := cur[c]; cd != nil {
			row["avg_pct"] = cd.all.avgOrNil()
			row["subjects"] = a.subjectEffect(cd, p, c)
		}
		list = append(list, row)
	}
	return map[string]any{"period": win.json(), "classes": list, "rules": insightRules()}, nil
}

// ---------- doors ----------

func insightArgs(q url.Values) (window, filt, bool, error) {
	win, err := parseWindow(q)
	return win, parseFilt(q), !strings.EqualFold(q.Get("compare"), "none"), err
}

func (a *App) insightRoutes(mux *http.ServeMux) {
	// API key
	mux.HandleFunc("GET /v1/insights/teachers", a.v1("analytics:read", func(w http.ResponseWriter, r *http.Request, k *apiKey) error {
		win, f, cmp, err := insightArgs(r.URL.Query())
		if err != nil {
			return err
		}
		out, err := a.insightTeachers(k.limitList(), win, f, 0, cmp, csvSet(r.URL.Query().Get("include"))["tests"])
		if err != nil {
			return err
		}
		return a.reply(w, r, pick(r.URL.Query(), out), nil)
	}))
	mux.HandleFunc("GET /v1/insights/tests", a.v1("analytics:read", func(w http.ResponseWriter, r *http.Request, k *apiKey) error {
		q := r.URL.Query()
		win, f, _, err := insightArgs(q)
		if err != nil {
			return err
		}
		classes := k.limitList()
		if c := strings.TrimSpace(q.Get("class")); c != "" {
			if !k.classOK(c) {
				return forbidden("This API key cannot read class " + c)
			}
			classes = []string{c}
		}
		limit, _ := strconv.Atoi(q.Get("limit"))
		if limit < 1 || limit > 500 {
			limit = 100
		}
		out, err := a.insightTests(classes, win, f, 0, strings.ToLower(strings.TrimSpace(q.Get("flag"))), limit)
		if err != nil {
			return err
		}
		return a.reply(w, r, out, nil)
	}))
	classes := func(w http.ResponseWriter, r *http.Request, k *apiKey, only string) error {
		q := r.URL.Query()
		win, f, cmp, err := insightArgs(q)
		if err != nil {
			return err
		}
		cl := k.limitList()
		if only != "" {
			c, err := a.canonicalClass(k, only)
			if err != nil {
				return err
			}
			cl = []string{c}
		}
		out, err := a.insightClasses(cl, win, f, cmp)
		if err != nil {
			return err
		}
		return a.reply(w, r, pick(q, out), nil)
	}
	mux.HandleFunc("GET /v1/insights/classes", a.v1("analytics:read", func(w http.ResponseWriter, r *http.Request, k *apiKey) error { return classes(w, r, k, "") }))
	mux.HandleFunc("GET /v1/insights/classes/{class}", a.v1("analytics:read", func(w http.ResponseWriter, r *http.Request, k *apiKey) error {
		return classes(w, r, k, r.PathValue("class"))
	}))
	mux.HandleFunc("GET /v1/insights/engagement", a.v1("analytics:read", func(w http.ResponseWriter, r *http.Request, k *apiKey) error {
		win, f, cmp, err := insightArgs(r.URL.Query())
		if err != nil {
			return err
		}
		out, err := a.insightClasses(k.limitList(), win, f, cmp)
		if err != nil {
			return err
		}
		list := []map[string]any{}
		for _, c := range out["classes"].([]map[string]any) {
			list = append(list, map[string]any{"class": c["class"], "engagement": c["engagement"]})
		}
		return a.reply(w, r, map[string]any{"period": win.json(), "classes": list}, nil)
	}))

	// admin portal
	mux.HandleFunc("GET /api/admin/insights/school", a.wrap("admin", a.adminInsightSchool))
	mux.HandleFunc("GET /api/admin/insights/teachers", a.wrap("admin", func(w http.ResponseWriter, r *http.Request, u *User) error {
		win, f, cmp, err := insightArgs(r.URL.Query())
		if err != nil {
			return err
		}
		out, err := a.insightTeachers(nil, win, f, 0, cmp, true)
		if err != nil {
			return err
		}
		writeJSON(w, 200, out)
		return nil
	}))
	mux.HandleFunc("GET /api/admin/insights/classes", a.wrap("admin", func(w http.ResponseWriter, r *http.Request, u *User) error {
		win, f, cmp, err := insightArgs(r.URL.Query())
		if err != nil {
			return err
		}
		out, err := a.insightClasses(nil, win, f, cmp)
		if err != nil {
			return err
		}
		writeJSON(w, 200, out)
		return nil
	}))
	// a teacher sees only their own numbers
	mux.HandleFunc("GET /api/insights/me", a.wrap("", func(w http.ResponseWriter, r *http.Request, u *User) error {
		win, f, cmp, err := insightArgs(r.URL.Query())
		if err != nil {
			return err
		}
		out, err := a.insightTeachers(nil, win, f, u.ID, cmp, true)
		if err != nil {
			return err
		}
		list := out["teachers"].([]map[string]any)
		var me any
		if len(list) > 0 {
			me = list[0]
		}
		writeJSON(w, 200, map[string]any{"period": out["period"], "me": me, "tests": out["tests"], "rules": out["rules"]})
		return nil
	}))
	// the weekly parent reports go out on a schedule; this publishes any that are due right now
	mux.HandleFunc("POST /api/admin/weekly/publish", a.wrap("admin", func(w http.ResponseWriter, r *http.Request, u *User) error {
		if err := a.publishWeeklyReports(); err != nil {
			return err
		}
		writeJSON(w, 200, map[string]any{"ok": true})
		return nil
	}))
}
