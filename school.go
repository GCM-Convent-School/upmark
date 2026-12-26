package main

// School insights: the whole school for a week, a month, a quarter or the session to date, set against the period
// before, with the reasons and what to do about them. Approved tests only.
//
// How it thinks:
//   - Two periods rarely test the same classes in the same subjects, so a plain average can move when nobody's work did.
//     The change that counts is LIKE FOR LIKE: only class sections and subjects tested in both periods, each weighted by
//     the smaller number of marks. Whatever is left of the plain change is the "mix".
//   - A teacher is compared INSIDE a class section: the same students' marks in this teacher's subject against their marks
//     in subjects other teachers take there. Strong and weak classes cancel out. One odd test is not a pattern, so the gap
//     has to repeat, period after period, on the same side.
//   - If the same subject shows the same gap under other teachers too, it is the subject, not the teacher, and it says so.
//   - The session to date has no "period before": it compares the later half of the session with the earlier half.

import (
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	gapPts        = 5.0  // a class-subject gap this big (and at least twice its own margin of error) counts as atypical
	gapMinPairs   = 8    // students with marks on both sides before a gap is measured
	moveMinMarks  = 8    // marks on both sides before a class-subject takes part in the like-for-like change
	schoolMove    = 2.0  // like-for-like points before the school is said to have moved
	sharpDrop     = -8.0 // a class-subject falling this much is worth opening
	weakClassPts  = -8.0 // a section this far under the school, in nearly every subject
	slidePts      = -12.0
	lowAttendance = 75.0
	maxFocus      = 6
	maxStudents   = 40
)

// ---------- periods ----------

type span struct {
	From, To string
	Label    string
}

func quarterStart(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month()-(t.Month()-1)%3, 1, 0, 0, 0, 0, time.Local)
}

// periodSpan is the whole calendar period that lies back periods before the one holding now.
// Weeks run Monday to Sunday; quarters are April-June (Q1) to January-March (Q4), as the session does.
func periodSpan(kind string, now time.Time, back int) span {
	var s, e time.Time
	label := ""
	switch kind {
	case "week":
		s = weekStart(now).AddDate(0, 0, -7*back)
		e = s.AddDate(0, 0, 6)
		if s.Month() == e.Month() {
			label = fmt.Sprintf("%d–%s", s.Day(), e.Format("2 Jan"))
		} else {
			label = s.Format("2 Jan") + " – " + e.Format("2 Jan")
		}
	case "month":
		s = time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.Local).AddDate(0, -back, 0)
		e = s.AddDate(0, 1, -1)
		label = s.Format("Jan 2006")
	case "quarter":
		s = quarterStart(now).AddDate(0, -3*back, 0)
		e = s.AddDate(0, 3, -1)
		label = fmt.Sprintf("Q%d · %s–%s", (int(s.Month())+8)%12/3+1, s.Format("Jan"), e.Format("Jan 2006"))
	default: // the session
		s = termStart(now).AddDate(-back, 0, 0)
		e = s.AddDate(1, 0, -1)
		label = fmt.Sprintf("Session %d-%02d", s.Year(), e.Year()%100)
	}
	return span{s.Format(dayFmt), e.Format(dayFmt), label}
}

func between(rows []mrow, from, to string) []mrow { // rows are in date order
	i := sort.Search(len(rows), func(i int) bool { return rows[i].date >= from })
	j := sort.Search(len(rows), func(i int) bool { return rows[i].date > to })
	if i >= j {
		return nil
	}
	return rows[i:j]
}

func dayOf(s string) time.Time { t, _ := time.ParseInLocation(dayFmt, s, time.Local); return t }

// ---------- like for like ----------

type cellKey struct{ class, section, subject string }

func (k cellKey) group() string { return groupLabel(k.class, k.section) }
func (k cellKey) label() string { return k.group() + " " + k.subject }

func cellsOf(rows []mrow) map[cellKey]*acc {
	out := map[cellKey]*acc{}
	for i := range rows {
		m := &rows[i]
		k := cellKey{m.class, m.section, m.subject}
		if out[k] == nil {
			out[k] = &acc{}
		}
		out[k].add(m)
	}
	return out
}

type move struct {
	k                    cellKey
	cur, prev, d, w, pts float64 // pts: how far this one cell moved the like-for-like change of the school
	n, tests             int
}

type fair struct {
	moves         []move
	change, cover float64 // cover: share of this period's marks that take part, in percent
	ok            bool
}

func fairChange(cur, prev map[cellKey]*acc, keep func(cellKey) bool) fair {
	var f fair
	sw, swd, matched, total := 0.0, 0.0, 0, 0
	for k, c := range cur {
		if keep != nil && !keep(k) {
			continue
		}
		total += c.n
		p := prev[k]
		if p == nil || c.n < moveMinMarks || p.n < moveMinMarks {
			continue
		}
		mv := move{k: k, cur: c.sum / float64(c.n), prev: p.sum / float64(p.n), n: c.n, tests: len(c.eids), w: math.Min(float64(c.n), float64(p.n))}
		mv.d = mv.cur - mv.prev
		sw += mv.w
		swd += mv.w * mv.d
		matched += c.n
		f.moves = append(f.moves, mv)
	}
	if sw == 0 {
		return f
	}
	f.ok, f.change, f.cover = true, swd/sw, float64(matched)/float64(total)*100
	for i := range f.moves {
		f.moves[i].pts = f.moves[i].w * f.moves[i].d / sw
	}
	sort.Slice(f.moves, func(i, j int) bool {
		if f.moves[i].pts != f.moves[j].pts {
			return f.moves[i].pts < f.moves[j].pts
		}
		return f.moves[i].k.label() < f.moves[j].k.label()
	})
	return f
}

func (f fair) val() any {
	if !f.ok {
		return nil
	}
	return r1(f.change)
}

func (m move) json() map[string]any {
	return map[string]any{"class": m.k.group(), "subject": m.k.subject, "avg_pct": r1(m.cur), "prev_pct": r1(m.prev), "change": r1(m.d), "school_pts": math.Round(m.pts*100) / 100, "marks": m.n, "tests": m.tests}
}

// ---------- gaps: a subject against the parallel subjects of the same students ----------

type gapKey struct {
	owner int64
	c     cellKey
}

type gap struct {
	pts, se, avg float64
	n            int
	parallel     []string
}

func (g gap) side() int { // -1 below, +1 above, 0 typical
	if math.Abs(g.pts) < gapPts || math.Abs(g.pts) < 2*g.se {
		return 0
	}
	if g.pts < 0 {
		return -1
	}
	return 1
}

// gapsOf measures every class section and subject once per period. byTeacher leaves out every subject the same teacher
// takes in that section, so a teacher is only compared with colleagues; otherwise a subject is set against all others.
func gapsOf(rows []mrow, byTeacher bool) map[gapKey]gap {
	type sum struct {
		s float64
		n int
	}
	type sub struct {
		all    map[int64]*sum
		owners map[int64]map[int64]*sum
	}
	put := func(m map[int64]*sum, sid int64, p float64) {
		if m[sid] == nil {
			m[sid] = &sum{}
		}
		m[sid].s += p
		m[sid].n++
	}
	secs := map[[2]string]map[string]*sub{}
	for i := range rows {
		m := &rows[i]
		if !m.scored {
			continue
		}
		sk := [2]string{m.class, m.section}
		if secs[sk] == nil {
			secs[sk] = map[string]*sub{}
		}
		s := secs[sk][m.subject]
		if s == nil {
			s = &sub{all: map[int64]*sum{}, owners: map[int64]map[int64]*sum{}}
			secs[sk][m.subject] = s
		}
		put(s.all, m.sid, m.pct)
		if s.owners[m.owner] == nil {
			s.owners[m.owner] = map[int64]*sum{}
		}
		put(s.owners[m.owner], m.sid, m.pct)
	}
	out := map[gapKey]gap{}
	for sk, subs := range secs {
		for name, s := range subs {
			sides := map[int64]map[int64]*sum{0: s.all}
			if byTeacher {
				sides = s.owners
			}
			for owner, mine := range sides {
				var others []*sub
				var names []string
				for n2, s2 := range subs {
					if n2 != name && (!byTeacher || s2.owners[owner] == nil) {
						others = append(others, s2)
						names = append(names, n2)
					}
				}
				var g gap
				sq := 0.0
				for sid, v := range mine {
					os, on := 0.0, 0
					for _, o := range others {
						if x := o.all[sid]; x != nil {
							os += x.s / float64(x.n)
							on++
						}
					}
					if on == 0 {
						continue
					}
					own := v.s / float64(v.n)
					d := own - os/float64(on)
					g.pts += d
					sq += d * d
					g.avg += own
					g.n++
				}
				if g.n < gapMinPairs {
					continue
				}
				n := float64(g.n)
				g.pts /= n
				g.avg /= n
				g.se = math.Sqrt(math.Max(0, sq/n-g.pts*g.pts) / n)
				sort.Strings(names)
				g.parallel = names
				out[gapKey{owner, cellKey{sk[0], sk[1], name}}] = g
			}
		}
	}
	return out
}

type pattern struct {
	k             gapKey
	points        []map[string]any // oldest first; periods without a comparison are left out
	streak, side  int
	evidence      int
	avgGap, avg   float64 // over the streak
	norm          float64
	normN         int
	subjectWide   bool
	status        string // continuous, watch, one_off, typical, thin
	parallel      []string
	minStud, last int
}

// teacherPatterns looks back over the buckets (oldest first) and finds gaps that keep repeating. need is how many
// tested periods in a row make a pattern; the newest one must be among the last three periods, so old news is not news.
func teacherPatterns(rows []mrow, buckets []span, need int) []*pattern {
	all := map[gapKey]*pattern{}
	hist := make([]map[gapKey]gap, len(buckets))
	for i, b := range buckets {
		hist[i] = gapsOf(between(rows, b.From, b.To), true)
		for k, g := range hist[i] {
			p := all[k]
			if p == nil {
				p = &pattern{k: k}
				all[k] = p
			}
			p.points = append(p.points, map[string]any{"label": b.Label, "gap": r1(g.pts), "avg_pct": r1(g.avg), "students": g.n, "side": g.side()})
			p.evidence++
			p.last = i
			p.parallel = g.parallel
		}
	}
	var out []*pattern
	for k, p := range all {
		var used []int
		for i := len(buckets) - 1; i >= 0; i-- {
			g, ok := hist[i][k]
			if !ok {
				continue
			}
			// a period just under the line, on the same side, neither counts nor breaks the run
			sd, near := g.side(), 0
			if g.pts <= -gapPts/2 {
				near = -1
			} else if g.pts >= gapPts/2 {
				near = 1
			}
			if p.side == 0 {
				p.side = near
			}
			if near == 0 || near != p.side {
				break
			}
			if sd == 0 {
				continue
			}
			p.streak++
			p.avgGap += g.pts
			p.avg += g.avg
			used = append(used, i)
			if p.minStud == 0 || g.n < p.minStud {
				p.minStud = g.n
			}
		}
		fresh := p.last >= len(buckets)-3
		switch {
		case p.streak >= need && fresh:
			p.status = "continuous"
		case p.streak >= 2 && p.streak == need-1 && fresh:
			p.status = "watch"
		case p.streak == 1 && p.evidence >= 3 && fresh:
			p.status = "one_off"
		case p.evidence >= 2 && p.streak == 0:
			p.status = "typical"
		default:
			p.status = "thin"
		}
		if p.streak > 0 {
			p.avgGap /= float64(p.streak)
			p.avg /= float64(p.streak)
			// the same subject, the same periods, other teachers
			s, n := 0.0, 0
			for _, i := range used {
				for k2, g2 := range hist[i] {
					if k2.c.subject == k.c.subject && k2.owner != k.owner {
						s += g2.pts
						n++
					}
				}
			}
			if n >= 2 {
				p.norm, p.normN = s/float64(n), n
				// at least half of the gap is there with other teachers as well
				p.subjectWide = p.norm*float64(p.side) >= math.Max(4, math.Abs(p.avgGap)/2)
			}
		}
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].avgGap != out[j].avgGap {
			return out[i].avgGap < out[j].avgGap
		}
		return out[i].k.c.label() < out[j].k.c.label()
	})
	return out
}

// ---------- the report ----------

type focusItem struct {
	score float64
	m     map[string]any
}

func countOf(n int, one string) string {
	if n == 1 {
		return "1 " + one
	}
	if strings.HasSuffix(one, "ss") {
		return fmt.Sprintf("%d %ses", n, one)
	}
	return fmt.Sprintf("%d %ss", n, one)
}

func pts(v float64) string {
	s := strconv.FormatFloat(math.Abs(r1(v)), 'f', -1, 64)
	if s == "1" {
		return "1 point"
	}
	return s + " points"
}

func listed(v []string, max int) string {
	if len(v) > max {
		return strings.Join(v[:max], ", ") + fmt.Sprintf(" and %d more", len(v)-max)
	}
	if len(v) > 1 {
		return strings.Join(v[:len(v)-1], ", ") + " and " + v[len(v)-1]
	}
	return strings.Join(v, "")
}

func share(n, of int) any {
	if of == 0 {
		return nil
	}
	return r1(float64(n) / float64(of) * 100)
}

// insightSchool builds the report. back < 0 means "the newest period that has approved marks".
func (a *App) insightSchool(kind string, back int, now time.Time) (map[string]any, error) {
	unit, plan := map[string]string{"week": "week", "month": "month", "quarter": "quarter", "till_date": "session"}[kind], map[string]int{"week": 8, "month": 6, "quarter": 4}[kind]
	if unit == "" {
		return nil, bad("period must be week, month, quarter or till_date")
	}
	today := now.Format(dayFmt)
	if back < 0 {
		back = 0
		var newest string
		a.db.QueryRow(`SELECT COALESCE(MAX(exam_date),'') FROM exams WHERE approved_at<>'' AND exam_date<=?`, today).Scan(&newest)
		for newest != "" && back < 520 && periodSpan(kind, now, back).From > newest {
			back++
		}
	}
	if back > 520 {
		return nil, bad("that is too far back")
	}
	sel := periodSpan(kind, now, back)
	full := sel
	if sel.To > today {
		sel.To = today
	}
	session := termStart(dayOf(sel.From)).Format(dayFmt)

	// buckets: the trend, oldest first; the last one is the period itself (or, for the session, its latest month)
	var buckets []span
	need := 3
	if kind == "till_date" {
		end := dayOf(sel.To)
		for i := 11; i >= 0; i-- {
			if b := periodSpan("month", time.Date(end.Year(), end.Month(), 1, 0, 0, 0, 0, time.Local), i); b.From >= sel.From {
				buckets = append(buckets, b)
			}
		}
	} else {
		for i := plan - 1; i >= 0; i-- {
			buckets = append(buckets, periodSpan(kind, now, back+i))
		}
		if kind == "quarter" {
			need = 2 // a session has only four
		}
	}
	rows, err := a.loadRows(nil, 0, window{From: buckets[0].From, To: sel.To}, filt{})
	if err != nil {
		return nil, err
	}
	cur := between(rows, sel.From, sel.To)

	// what is compared with what
	later, earlier := cur, []mrow(nil)
	cmp := map[string]any{}
	prevLabel, prevUnit := "", "last "+unit
	if kind == "till_date" {
		if len(cur) > 0 {
			f, l := dayOf(cur[0].date), dayOf(cur[len(cur)-1].date)
			mid := f.AddDate(0, 0, int(l.Sub(f).Hours()/24)/2)
			earlier, later = between(cur, sel.From, mid.Format(dayFmt)), between(cur, mid.AddDate(0, 0, 1).Format(dayFmt), sel.To)
			prevLabel, prevUnit = "up to "+mid.Format("2 Jan"), "the first half of the session"
			cmp["basis"], cmp["from"], cmp["to"] = "halves", sel.From, mid.Format(dayFmt)
		}
	} else {
		p := periodSpan(kind, now, back+1)
		earlier = between(rows, p.From, p.To)
		prevLabel = p.Label
		if back > 0 {
			prevUnit = "the " + unit + " before"
		}
		cmp["basis"], cmp["from"], cmp["to"] = "previous", p.From, p.To
	}
	newSession := kind != "till_date" && cmp["from"].(string) < session
	if newSession {
		earlier = nil // other students sat in these classes: there is nothing fair to compare with
	}
	cmp["label"], cmp["new_session"] = prevLabel, newSession

	cd, lcd, pcd := buildCD(cur), buildCD(later), buildCD(earlier)
	cells, lcells, pcells := cellsOf(cur), cellsOf(later), cellsOf(earlier)
	fc := fairChange(lcells, pcells, nil)
	raw := subAny(lcd.all.avgOrNil(), pcd.all.avgOrNil())
	cmp["avg_pct"] = pcd.all.avgOrNil()

	// ---- the school in numbers ----
	var roll, waiting, drafts, stale int
	a.db.QueryRow(`SELECT COUNT(*) FROM students WHERE active=1`).Scan(&roll)
	turns, err := a.turnaround(nil, window{From: sel.From, To: sel.To})
	if err != nil {
		return nil, err
	}
	var lock []float64
	late := 0
	for _, t := range turns {
		waiting += t.pendingApproval
		drafts += t.openDrafts
		stale += t.stale
		lock = append(lock, t.lockDays...)
		late += t.locked - t.onTime
	}
	tested := 0
	for _, s := range cd.stu {
		if s.n > 0 {
			tested++
		}
	}
	bands := func(c *acc) map[string]any {
		return map[string]any{"below_pct": share(c.below, c.n), "average_pct": share(c.n-c.below-c.excellent, c.n), "excellent_pct": share(c.excellent, c.n), "absent_pct": share(c.absent, c.n+c.absent)}
	}
	school := map[string]any{"avg_pct": cd.all.avgOrNil(), "marks": cd.all.n, "tests": cd.testCount(), "students_tested": tested, "students": roll, "bands": bands(&cd.all), "prev_bands": bands(&pcd.all), "later_bands": bands(&lcd.all),
		"raw_change": raw, "fair_change": fc.val(), "coverage_pct": nil, "mix_effect": nil, "waiting_approval": waiting, "open_drafts": drafts, "stale_drafts": stale, "median_days_to_lock": median(lock)}
	verdict := "no_comparison"
	if fc.ok {
		school["coverage_pct"], school["mix_effect"] = r1(fc.cover), subAny(raw, fc.val())
		switch {
		case fc.cover < 30:
			verdict = "different_mix"
		case fc.change >= schoolMove:
			verdict = "up"
		case fc.change <= -schoolMove:
			verdict = "down"
		default:
			verdict = "steady"
		}
	} else if earlier != nil && pcd.all.n > 0 && cd.all.n > 0 {
		verdict = "different_mix"
	}
	school["verdict"] = verdict
	if kind != "till_date" {
		// tests are counted to the same day of the period before, so a week in progress is not set against a whole one
		p := cmp["from"].(string)
		to := dayOf(p).AddDate(0, 0, int(math.Round(dayOf(sel.To).Sub(dayOf(sel.From)).Hours()/24))).Format(dayFmt)
		if to > cmp["to"].(string) || full.To <= today {
			to = cmp["to"].(string)
		}
		pr := between(rows, p, to)
		school["prev_tests"] = buildCD(pr).testCount()
	}

	trend := []map[string]any{}
	for _, b := range buckets {
		x := acc{}
		for _, m := range between(rows, b.From, b.To) {
			x.add(&m)
		}
		trend = append(trend, map[string]any{"label": b.Label, "from": b.From, "avg_pct": x.avgOrNil(), "below_pct": share(x.below, x.n), "excellent_pct": share(x.excellent, x.n), "tests": len(x.eids), "marks": x.n})
	}

	// ---- classes, subjects and the map ----
	subGap := gapsOf(cur, false)
	secAcc := map[[2]string]*acc{}
	for k, c := range cells {
		sk := [2]string{k.class, k.section}
		if secAcc[sk] == nil {
			secAcc[sk] = &acc{}
		}
		s := secAcc[sk]
		s.sum += c.sum
		s.n += c.n
		s.below += c.below
		s.excellent += c.excellent
		s.absent += c.absent
	}
	secKeys := [][2]string{}
	for sk := range secAcc {
		secKeys = append(secKeys, sk)
	}
	sort.Slice(secKeys, func(i, j int) bool { return classLess(secKeys[i], secKeys[j]) })
	subjects := []string{}
	for s := range cd.sub {
		subjects = append(subjects, s)
	}
	sort.Strings(subjects)

	classes := []map[string]any{}
	type wholeClass struct {
		sk    [2]string
		under float64
		subs  int
		studs int
	}
	var wholeLow []wholeClass
	studsIn := map[[2]string]map[int64]bool{}
	for i := range cur {
		m := &cur[i]
		if m.scored {
			sk := [2]string{m.class, m.section}
			if studsIn[sk] == nil {
				studsIn[sk] = map[int64]bool{}
			}
			studsIn[sk][m.sid] = true
		}
	}
	for _, sk := range secKeys {
		s := secAcc[sk]
		f := fairChange(lcells, pcells, func(k cellKey) bool { return k.class == sk[0] && k.section == sk[1] })
		row := map[string]any{"class": groupLabel(sk[0], sk[1]), "avg_pct": s.avgOrNil(), "fair_change": f.val(), "below_pct": share(s.below, s.n), "excellent_pct": share(s.excellent, s.n), "absent_pct": share(s.absent, s.n+s.absent), "marks": s.n}
		cl := map[string]any{}
		tot, under, diff := 0, 0, 0.0
		for _, sub := range subjects {
			k := cellKey{sk[0], sk[1], sub}
			c := cells[k]
			if c == nil || c.n == 0 {
				continue
			}
			x := map[string]any{"avg_pct": c.avgOrNil(), "marks": c.n, "tests": len(c.eids), "gap": nil, "side": 0, "change": nil}
			if g, ok := subGap[gapKey{0, k}]; ok {
				x["gap"], x["side"] = r1(g.pts), g.side()
			}
			if l, p := lcells[k], pcells[k]; l != nil && p != nil && l.n >= moveMinMarks && p.n >= moveMinMarks {
				x["change"] = r1(l.sum/float64(l.n) - p.sum/float64(p.n))
			}
			cl[sub] = x
			// this section against the rest of the school in the same subject
			if o := cd.sub[sub]; c.n >= moveMinMarks && o.n-c.n >= moveMinMarks {
				d := c.sum/float64(c.n) - (o.sum-c.sum)/float64(o.n-c.n)
				tot++
				diff += d
				if d <= -3 {
					under++
				}
			}
		}
		row["subjects"] = cl
		classes = append(classes, row)
		if tot >= 3 && float64(under) >= 0.8*float64(tot) && diff/float64(tot) <= weakClassPts {
			wholeLow = append(wholeLow, wholeClass{sk, diff / float64(tot), tot, len(studsIn[sk])})
		}
	}
	type subWeak struct {
		name        string
		gap         float64
		low, of, st int
	}
	var weakSubs []subWeak
	subjOut := []map[string]any{}
	for _, sub := range subjects {
		c := cd.sub[sub]
		f := fairChange(lcells, pcells, func(k cellKey) bool { return k.subject == sub })
		row := map[string]any{"subject": sub, "avg_pct": c.avgOrNil(), "marks": c.n, "tests": len(c.eids), "fair_change": f.val(), "below_pct": share(c.below, c.n), "excellent_pct": share(c.excellent, c.n), "gap": nil, "low_classes": 0, "classes": 0}
		w := subWeak{name: sub}
		sum, n := 0.0, 0
		for k, g := range subGap {
			if k.c.subject != sub {
				continue
			}
			w.of++
			sum += g.pts * float64(g.n)
			n += g.n
			if g.side() < 0 {
				w.low++
				w.st += g.n
			}
		}
		if n > 0 {
			w.gap = sum / float64(n)
			row["gap"], row["low_classes"], row["classes"] = r1(w.gap), w.low, w.of
		}
		if w.of >= 3 && float64(w.low) >= 0.6*float64(w.of) {
			weakSubs = append(weakSubs, w)
		}
		subjOut = append(subjOut, row)
	}

	// ---- teachers against parallel subjects, over time ----
	var tb []span
	for _, b := range buckets {
		if b.From >= session {
			tb = append(tb, b)
		}
	}
	pats := teacherPatterns(rows, tb, need)
	names := map[int64]string{}
	for i := range rows {
		names[rows[i].owner] = rows[i].teacher
	}
	taught := map[gapKey]bool{}
	for _, b := range tb {
		for _, m := range between(rows, b.From, b.To) {
			if m.scored {
				taught[gapKey{m.owner, cellKey{m.class, m.section, m.subject}}] = true
			}
		}
	}
	type tview struct {
		id                                                 int64
		below, above, watchB, watchA, typical, judged, one []*pattern
	}
	tv := map[int64]*tview{}
	thin := 0
	for _, p := range pats {
		t := tv[p.k.owner]
		if t == nil {
			t = &tview{id: p.k.owner}
			tv[p.k.owner] = t
		}
		switch p.status {
		case "continuous", "watch":
			d := &t.below
			if p.side > 0 {
				d = &t.above
			}
			if p.status == "watch" {
				d = &t.watchB
				if p.side > 0 {
					d = &t.watchA
				}
			}
			*d = append(*d, p)
			t.judged = append(t.judged, p)
		case "typical":
			t.typical = append(t.typical, p)
			t.judged = append(t.judged, p)
		case "one_off":
			t.one = append(t.one, p)
			t.judged = append(t.judged, p)
		default:
			thin++
		}
	}
	patJSON := func(p *pattern) map[string]any {
		reading := "specific"
		if p.subjectWide {
			reading = "subject_wide"
		} else if p.normN == 0 {
			reading = "no_other_teacher"
		}
		m := map[string]any{"class": p.k.c.group(), "subject": p.k.c.subject, "direction": map[int]string{-1: "below", 1: "above"}[p.side], "status": p.status, "streak": p.streak, "avg_gap": r1(p.avgGap), "avg_pct": r1(p.avg),
			"points": p.points, "parallel": p.parallel, "students": p.minStud, "reading": reading, "same_subject_gap": nil}
		if p.normN > 0 {
			m["same_subject_gap"] = r1(p.norm)
		}
		return m
	}
	atyp := []map[string]any{}
	addT := func(t *tview, side string, pat, watch []*pattern) {
		if len(pat)+len(watch) == 0 {
			return
		}
		list := []map[string]any{}
		worst, nWide := 0.0, 0
		for _, p := range append(append([]*pattern{}, pat...), watch...) {
			list = append(list, patJSON(p))
			worst = math.Max(worst, math.Abs(p.avgGap))
			if p.subjectWide {
				nWide++
			}
		}
		wide := nWide*2 > len(list)
		hit, others := len(list), len(t.judged)-len(list)
		scope, note := "", ""
		where := pat
		if len(where) == 0 {
			where = watch
		}
		low := side == "below"
		switch {
		case wide:
			scope = "subject"
			note = "The same subject shows the same gap with other teachers, so look at the subject across the school before the teacher."
		case others >= 1 && hit == 1:
			scope = "one_class"
			note = countOf(others, "other class-subject") + " of theirs " + map[bool]string{true: "is", false: "are"}[others == 1] + " not showing this, so start with this class rather than the teacher."
		case hit >= 2 && hit >= others:
			scope = "across"
			note = "It shows in most of the classes they teach, so talk about the paper level, marking and teaching plan together."
		case hit >= 2:
			scope = "some"
			note = fmt.Sprintf("It shows in %d of %d classes that could be judged. Compare what differs between them.", hit, len(t.judged))
		default:
			scope = "only"
			note = "This is the only class of theirs that could be judged so far."
		}
		if !low && !wide {
			if where[0].avg >= tooEasyAvg {
				note = "Marks here are very high. Check that the papers are not too easy before copying the method."
			} else {
				note = "Ask what they do differently here and share it with teachers of the same class."
			}
		}
		status := "watch"
		if len(pat) > 0 {
			status = "continuous"
		}
		atyp = append(atyp, map[string]any{"teacher_id": t.id, "teacher": names[t.id], "direction": side, "status": status, "scope": scope, "note": note, "largest_gap": r1(worst), "patterns": list, "judged": len(t.judged)})
	}
	for _, t := range tv {
		addT(t, "below", t.below, t.watchB)
		addT(t, "above", t.above, t.watchA)
	}
	rankOf := func(m map[string]any) int {
		r := 0
		if m["status"] != "continuous" {
			r += 4
		}
		if m["direction"] != "below" {
			r += 2
		}
		if m["scope"] == "subject" {
			r++
		}
		return r
	}
	sort.Slice(atyp, func(i, j int) bool {
		if x, y := rankOf(atyp[i]), rankOf(atyp[j]); x != y {
			return x < y
		}
		if x, y := atyp[i]["largest_gap"].(float64), atyp[j]["largest_gap"].(float64); x != y {
			return x > y
		}
		return atyp[i]["teacher"].(string) < atyp[j]["teacher"].(string)
	})
	step := unit
	if kind == "till_date" {
		step = "month"
	}
	noParallel := 0
	seen := map[gapKey]bool{}
	for _, p := range pats {
		seen[p.k] = true
	}
	for k := range taught {
		if !seen[k] {
			noParallel++
		}
	}
	teachers := map[string]any{"need": need, "step": step, "looked_back": len(tb), "atypical": atyp, "judged": len(pats) - thin, "too_early": thin, "no_comparison": noParallel}

	// ---- students to catch early ----
	students, studentTotal := a.studentsToCatch(cd, lcd, pcd, later, earlier)

	// ---- what to focus on, what to leave alone ----
	var focus, leave []focusItem
	add := func(l *[]focusItem, score float64, kind, title, why, do string, extra map[string]any) {
		m := map[string]any{"kind": kind, "title": title, "why": why, "do": do}
		for k, v := range extra {
			m[k] = v
		}
		*l = append(*l, focusItem{score, m})
	}
	for _, w := range weakSubs {
		add(&focus, math.Abs(w.gap)*float64(w.st), "subject", w.name+" is weak across the school, not in one class",
			fmt.Sprintf("In %d of %d class sections students score lower in %s than in their other subjects, by %s on average.", w.low, w.of, w.name, pts(w.gap)),
			"Treat it as one subject plan: common remedial topics, shared papers and one review with all "+w.name+" teachers together.", map[string]any{"students": w.st})
	}
	weakSub := map[string]bool{}
	for _, w := range weakSubs {
		weakSub[w.name] = true
	}
	lowClass := map[[2]string]bool{}
	for _, w := range wholeLow {
		lowClass[w.sk] = true
		g := groupLabel(w.sk[0], w.sk[1])
		add(&focus, math.Abs(w.under)*float64(w.studs), "class", g+" is behind in nearly every subject",
			fmt.Sprintf("It is %s under the rest of the school on average, across %d subjects with different teachers.", pts(w.under), w.subs),
			"This is a class matter, not one teacher's. Begin with the class teacher: attendance, basics and study habits.", map[string]any{"students": w.studs})
	}
	named := map[cellKey]bool{}
	for _, t := range tv {
		var where []string
		g, st := 0.0, 0
		for _, p := range t.below {
			if p.subjectWide {
				continue // that is a matter for the subject, above
			}
			named[p.k.c] = true
			where = append(where, p.k.c.label())
			g += p.avgGap
			st += p.minStud
		}
		if len(where) == 0 {
			continue
		}
		g /= float64(len(where))
		do := "Sit with the teacher, look at two recent papers next to a parallel subject's, and agree one change to try."
		if len(t.judged)-len(t.below)-len(t.watchB) > 0 {
			do = "Their other classes look normal, so visit this class first and ask what is different here."
		}
		add(&focus, 1.5*math.Abs(g)*float64(st), "teacher", names[t.id]+": "+listed(where, 3)+map[bool]string{true: " stays", false: " stay"}[len(where) == 1]+" below parallel subjects",
			fmt.Sprintf("The same students score %s lower here than in subjects other teachers take, for at least %d tested %ss in a row.", pts(g), need, step), do, map[string]any{"students": st, "teacher_id": t.id})
	}
	mix := subAny(raw, fc.val())
	rawF, _ := floatOf(raw)
	mixF, hasMix := floatOf(mix)
	shown := 0
	for _, m := range fc.moves {
		if m.d > sharpDrop || shown >= 2 {
			continue
		}
		if lowClass[[2]string{m.k.class, m.k.section}] || weakSub[m.k.subject] || named[m.k] {
			continue
		}
		shown++
		do := fmt.Sprintf("%s in this period all point the same way. Find the topics lost and re-teach them before the next test.", countOf(m.tests, "test"))
		if m.tests == 1 {
			do = "This rests on one test. Look at the paper first: if it was harder than usual, wait for the next one."
		}
		sc := math.Abs(m.d) * m.w
		if m.tests == 1 {
			sc *= 0.6
		}
		add(&focus, sc, "drop", m.k.label()+" fell sharply", fmt.Sprintf("%s%% on average, down %s from %s%%.", fmtNum(r1(m.cur)), pts(m.d), fmtNum(r1(m.prev))), do, map[string]any{"students": int(m.w) / max(1, m.tests)})
	}
	// low marks piled up in a few places
	type pile struct {
		k     cellKey
		below int
		n     int
	}
	var piles []pile
	for k, c := range cells {
		if c.below > 0 {
			piles = append(piles, pile{k, c.below, c.n})
		}
	}
	sort.Slice(piles, func(i, j int) bool {
		if piles[i].below != piles[j].below {
			return piles[i].below > piles[j].below
		}
		return piles[i].k.label() < piles[j].k.label()
	})
	if len(cells) >= 6 && len(piles) >= 1 && cd.all.below >= 15 {
		top := piles
		if len(top) > 3 {
			top = top[:3]
		}
		b, n := 0, 0
		var where []string
		for _, p := range top {
			b += p.below
			n += p.n
			where = append(where, p.k.label())
		}
		bs, ns := float64(b)/float64(cd.all.below), float64(n)/float64(cd.all.n)
		if bs >= 0.4 && bs >= 1.5*ns {
			add(&focus, float64(b)*12, "remedial", fmt.Sprintf("%.0f%% of all marks under %.0f%% come from %s", bs*100, belowAvgBelow, countOf(len(top), "class-subject")),
				listed(where, 3)+fmt.Sprintf(" hold %d of the school's %d low marks.", b, cd.all.below), "Put remedial hours here first. The same effort spread over the whole school would reach far fewer weak marks.", nil)
		}
	}
	if studentTotal > 0 {
		add(&focus, float64(studentTotal)*10, "students", countOf(studentTotal, "student")+" to catch early",
			"They are either sliding faster than their own class or under "+fmtNum(belowAvgBelow)+"% in several subjects at once.", "Share the list below with class teachers and speak to these families first.", map[string]any{"students": studentTotal})
	}
	if at := a.attendanceEffect(sel, cd, kind); at != nil {
		school["attendance"] = at
		if d, ok := floatOf(at["gap"]); ok && d <= -5 {
			n := at["low_students"].(int)
			add(&focus, math.Abs(d)*float64(n), "attendance", countOf(n, "student")+" under "+fmtNum(lowAttendance)+"% attendance are paying for it in marks",
				"They score "+pts(d)+" below their own classmates.", "For these students a call about attendance will do more than extra worksheets.", map[string]any{"students": n})
		}
	}
	if ab := cd.all.absent; ab >= 15 && float64(ab)/float64(cd.all.n+ab)*100 >= 10 {
		add(&focus, float64(ab)*5, "absence", fmt.Sprintf("%v%% of test papers were missed", share(ab, cd.all.n+ab)), countOf(ab, "absence")+" on test days. Those students have no mark, so averages look better than they are.", "Fix a retest day and record those marks.", nil)
	}
	if kind != "week" {
		blind, of, err := a.untested(session, sel)
		if err != nil {
			return nil, err
		}
		school["untested"] = blind
		if len(blind) > 0 && (full.To <= today || dayOf(today).Sub(dayOf(full.From)) >= dayOf(full.To).Sub(dayOf(full.From))*6/10) {
			add(&focus, float64(len(blind))*60, "blind", countOf(len(blind), "class-subject")+" had no test at all", fmt.Sprintf("Out of %d that are taught: %s. Problems there cannot be seen in any report.", of, listed(blind, 4)), "Ask for at least one test in each before the "+map[string]string{"month": "month", "quarter": "quarter", "till_date": "session"}[kind]+" closes.", nil)
		}
	}
	if stale > 0 || waiting > 0 {
		var w []string
		if waiting > 0 {
			w = append(w, countOf(waiting, "locked test")+" waiting for approval")
		}
		if stale > 0 {
			w = append(w, countOf(stale, "draft")+" older than three days")
		}
		add(&focus, float64(waiting+stale)*40, "process", "Some marks are not in this report yet", listed(w, 2)+".", "Clear these first. The picture above may change once they are in.", nil)
	}

	if hasMix && fc.cover >= 30 && math.Abs(rawF) >= schoolMove && math.Abs(fc.change) < schoolMove && math.Abs(mixF) >= schoolMove {
		add(&leave, 1000, "mix", fmt.Sprintf("The plain average moved by %s, but the work did not", pts(rawF)), "Different classes and subjects were tested this time. Where the same ones were tested in both periods, marks are steady.", "", nil)
	}
	if len(weakSubs) > 0 {
		n := 0
		var who []string
		for _, t := range tv {
			w := len(t.below) > 0
			for _, p := range t.below {
				w = w && p.subjectWide
			}
			if w {
				n++
				who = append(who, names[t.id])
			}
		}
		if n > 0 {
			sort.Strings(who)
			add(&leave, 900, "teacher", "Do not single out "+listed(who, 3), "Their marks are low against parallel subjects, but so are the same subject's marks with other teachers.", "", nil)
		}
	}
	var ones []string
	for _, p := range pats {
		if p.status == "one_off" && p.side < 0 {
			ones = append(ones, p.k.c.label())
		}
	}
	if len(ones) > 0 {
		add(&leave, 800, "one_off", countOf(len(ones), "one-off dip"), listed(ones, 3)+": low this once, normal before. Watch the next test, no action yet.", "", nil)
	}
	var strong []string
	for i := len(fc.moves) - 1; i >= 0 && len(strong) < 3; i-- {
		if m := fc.moves[i]; m.d >= -sharpDrop {
			strong = append(strong, fmt.Sprintf("%s (+%s)", m.k.label(), fmtNum(r1(m.d))))
		}
	}
	if len(strong) > 0 {
		add(&leave, 700, "keep", "Working well, keep it going", listed(strong, 3)+" rose the most like for like.", "", nil)
	}
	var fine []string
	for _, s := range subjOut {
		if g, ok := floatOf(s["gap"]); ok && s["classes"].(int) >= 2 && s["low_classes"].(int) == 0 && g > -2 {
			if c, has := floatOf(s["fair_change"]); !has || c > -schoolMove {
				fine = append(fine, s["subject"].(string))
			}
		}
	}
	if len(fine) > 0 {
		add(&leave, 600, "fine", "No extra push needed in "+listed(fine, 4), "No class is behind its other subjects here and marks are not falling.", "", nil)
	}

	pack := func(l []focusItem, max int) []map[string]any {
		sort.SliceStable(l, func(i, j int) bool {
			if l[i].score != l[j].score {
				return l[i].score > l[j].score
			}
			return l[i].m["title"].(string) < l[j].m["title"].(string)
		})
		out := []map[string]any{}
		for _, x := range l {
			if len(out) < max {
				out = append(out, x.m)
			}
		}
		return out
	}
	ups, downs := []map[string]any{}, []map[string]any{}
	for i, j := 0, len(fc.moves)-1; i < 5; i, j = i+1, j-1 {
		if i < len(fc.moves) && fc.moves[i].d <= -schoolMove {
			downs = append(downs, fc.moves[i].json())
		}
		if j >= 0 && fc.moves[j].d >= schoolMove {
			ups = append(ups, fc.moves[j].json())
		}
	}

	eng := map[string]any{"seen_pct": nil, "prev_pct": nil}
	seenPct := func(w window) any {
		m, err := a.engagement(nil, w)
		if err != nil {
			return nil
		}
		s, n := 0, 0
		for _, e := range m {
			s += e.seen
			n += e.sent
		}
		return share(s, n)
	}
	eng["seen_pct"] = seenPct(window{From: sel.From, To: sel.To})
	if kind != "till_date" {
		eng["prev_pct"] = seenPct(window{From: cmp["from"].(string), To: cmp["to"].(string)})
	}

	older := 0
	a.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM exams WHERE approved_at<>'' AND exam_date<?)`, sel.From).Scan(&older)
	return map[string]any{
		"period":        map[string]any{"kind": kind, "back": back, "from": sel.From, "to": sel.To, "ends": full.To, "label": sel.Label, "in_progress": full.To > today, "has_older": older == 1, "has_newer": back > 0},
		"compared_with": cmp, "headline": schoolHeadline(school, prevUnit, verdict, fc, raw, newSession), "school": school, "trend": trend, "focus": pack(focus, maxFocus), "leave": pack(leave, 5),
		"moved_up": ups, "moved_down": downs, "classes": classes, "subjects": subjOut, "teachers": teachers, "students": students, "students_total": studentTotal, "parents": eng,
		"rules": map[string]any{"gap_pts": gapPts, "min_pairs": gapMinPairs, "min_marks": moveMinMarks, "school_move": schoolMove, "below_under": belowAvgBelow, "excellent_from": excellentFrom},
	}, nil
}

// classLess puts Grade 2 before Grade 10.
func classLess(x, y [2]string) bool {
	num := func(s string) int {
		n, got := 0, false
		for _, r := range s {
			if r >= '0' && r <= '9' {
				n, got = n*10+int(r-'0'), true
			} else if got {
				break
			}
		}
		if !got {
			return -1
		}
		return n
	}
	if a, b := num(x[0]), num(y[0]); a != b {
		return a < b
	}
	if x[0] != y[0] {
		return x[0] < y[0]
	}
	return x[1] < y[1]
}

func schoolHeadline(s map[string]any, prevUnit, verdict string, f fair, raw any, newSession bool) string {
	avg, ok := floatOf(s["avg_pct"])
	if !ok {
		return "No approved marks in this period yet."
	}
	out := fmt.Sprintf("The school averages %s%%", fmtNum(avg))
	switch verdict {
	case "up":
		out += fmt.Sprintf(" and is doing better than %s: up %s like for like.", prevUnit, pts(f.change))
	case "down":
		out += fmt.Sprintf(" and has slipped since %s: down %s like for like.", prevUnit, pts(f.change))
	case "steady":
		out += fmt.Sprintf(" and is steady against %s.", prevUnit)
	case "different_mix":
		out += fmt.Sprintf(". Mostly different classes and subjects were tested in %s, so the two cannot be compared fairly.", prevUnit)
	default:
		if newSession {
			out += ". This is the start of a new session, so there is no earlier period to compare with."
		} else {
			out += ". There are no approved marks to compare with."
		}
	}
	if r, has := floatOf(raw); has && (verdict == "up" || verdict == "down") && r*f.change < 0 && math.Abs(r) >= 1 {
		out += " The plain average moved the other way only because different classes and subjects were tested."
	}
	return out
}

// studentsToCatch: sliding faster than their own class section in the same subjects, or low in several subjects at once.
func (a *App) studentsToCatch(cd, lcd, pcd *cdata, later, earlier []mrow) ([]map[string]any, int) {
	type who struct {
		sid          int64
		avg, change  float64
		moved        bool
		low, subs    int
		lowNames     []string
		group, k     string
		roll, reason string
	}
	sec := map[int64][2]string{}
	for i := range cd.rows {
		sec[cd.rows[i].sid] = [2]string{cd.rows[i].class, cd.rows[i].section}
	}
	lc, pc := cellsOf(later), cellsOf(earlier)
	var list []who
	for sid, st := range cd.stu {
		if st.n == 0 {
			continue
		}
		w := who{sid: sid, avg: st.sum / float64(st.n), group: groupLabel(sec[sid][0], sec[sid][1])}
		own, class, n := 0.0, 0.0, 0
		for sub, x := range cd.stuSub[sid] {
			if x.n == 0 {
				continue
			}
			w.subs++
			if x.sum/float64(x.n) < belowAvgBelow {
				w.low++
				w.lowNames = append(w.lowNames, sub)
			}
			l, p := lcd.stuSub[sid][sub], pcd.stuSub[sid][sub]
			k := cellKey{sec[sid][0], sec[sid][1], sub}
			if l != nil && p != nil && l.n > 0 && p.n > 0 && lc[k] != nil && pc[k] != nil {
				own += l.sum/float64(l.n) - p.sum/float64(p.n)
				class += lc[k].sum/float64(lc[k].n) - pc[k].sum/float64(pc[k].n)
				n++
			}
		}
		if n >= 2 {
			w.change, w.moved = own/float64(n), true
		}
		slide := w.moved && w.change <= slidePts && w.change-class/float64(n) <= slidePts+2
		many := w.low >= 3 || (w.low >= 2 && w.low == w.subs)
		sort.Strings(w.lowNames)
		switch {
		case slide && many:
			w.reason = "both"
		case slide:
			w.reason = "sliding"
		case many:
			w.reason = "low"
		default:
			continue
		}
		list = append(list, w)
	}
	sort.Slice(list, func(i, j int) bool {
		if (list[i].reason == "both") != (list[j].reason == "both") {
			return list[i].reason == "both"
		}
		if list[i].avg != list[j].avg {
			return list[i].avg < list[j].avg
		}
		return list[i].sid < list[j].sid
	})
	total := len(list)
	if len(list) > maxStudents {
		list = list[:maxStudents]
	}
	out := []map[string]any{}
	for _, w := range list {
		var name, roll string
		a.db.QueryRow(`SELECT name, roll_no FROM students WHERE id=?`, w.sid).Scan(&name, &roll)
		m := map[string]any{"student": name, "roll": roll, "class": w.group, "avg_pct": r1(w.avg), "change": nil, "low_subjects": w.lowNames, "reason": w.reason}
		if w.moved {
			m["change"] = r1(w.change)
		}
		out = append(out, m)
	}
	return out, total
}

// attendanceEffect sets students with low attendance against their own class section's average. Attendance is kept by month.
func (a *App) attendanceEffect(sel span, cd *cdata, kind string) map[string]any {
	if kind == "week" {
		return nil
	}
	rows, err := a.db.Query(`SELECT student_id, SUM(present), SUM(working_days) FROM attendance
		WHERE month>=? AND month<=? AND working_days>0 GROUP BY student_id`, sel.From[:7], sel.To[:7])
	if err != nil {
		return nil
	}
	defer rows.Close()
	cells := cellsOf(cd.rows)
	low, with, sum := 0, 0, 0.0
	diff := map[int64][2]float64{}
	for i := range cd.rows {
		if m := &cd.rows[i]; m.scored {
			c := cells[cellKey{m.class, m.section, m.subject}]
			d := diff[m.sid]
			diff[m.sid] = [2]float64{d[0] + m.pct - c.sum/float64(c.n), d[1] + 1}
		}
	}
	for rows.Next() {
		var sid int64
		var present, days float64
		if rows.Scan(&sid, &present, &days) != nil || diff[sid][1] == 0 {
			continue
		}
		with++
		if present/days*100 < lowAttendance {
			low++
			sum += diff[sid][0] / diff[sid][1]
		}
	}
	if with == 0 {
		return nil
	}
	m := map[string]any{"students": with, "low_students": low, "gap": nil, "under": lowAttendance}
	if low >= 5 {
		m["gap"] = r1(sum / float64(low))
	}
	return m
}

// untested lists class-subjects that are taught but had no test of any status in the period. Subjects that nobody has
// tested in UpMark this session (games, music) are not expected here.
func (a *App) untested(session string, sel span) ([]string, int, error) {
	rows, err := a.db.Query(`SELECT DISTINCT al.class_name, al.section, al.subject,
			EXISTS(SELECT 1 FROM exams e JOIN exam_subjects x ON x.exam_id=e.id WHERE e.class_name=al.class_name AND e.section=al.section AND x.subject=al.subject AND e.exam_date>=? AND e.exam_date<=?)
		FROM allocations al JOIN users u ON u.id=al.user_id AND u.active=1
		WHERE al.subject IN (SELECT x.subject FROM exam_subjects x JOIN exams e ON e.id=x.exam_id WHERE e.exam_date>=? AND e.exam_date<=?)
		  AND EXISTS(SELECT 1 FROM students s WHERE s.class_name=al.class_name AND s.section=al.section AND s.active=1)`, sel.From, sel.To, session, sel.To)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var miss []cellKey
	n := 0
	for rows.Next() {
		var k cellKey
		var has bool
		if err := rows.Scan(&k.class, &k.section, &k.subject, &has); err != nil {
			return nil, 0, err
		}
		n++
		if !has {
			miss = append(miss, k)
		}
	}
	sort.Slice(miss, func(i, j int) bool {
		x, y := [2]string{miss[i].class, miss[i].section}, [2]string{miss[j].class, miss[j].section}
		if x != y {
			return classLess(x, y)
		}
		return miss[i].subject < miss[j].subject
	})
	out := []string{}
	for _, k := range miss {
		out = append(out, k.label())
	}
	return out, n, rows.Err()
}

func (a *App) adminInsightSchool(w http.ResponseWriter, r *http.Request, u *User) error {
	q := r.URL.Query()
	kind, back := q.Get("period"), -1
	if kind == "" {
		kind = "week"
	}
	if s := q.Get("back"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 {
			return bad("back must be 0 or more")
		}
		back = n
	}
	out, err := a.insightSchool(kind, back, time.Now())
	if err != nil {
		return err
	}
	writeJSON(w, 200, out)
	return nil
}
