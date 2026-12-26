package main

import (
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// schoolFixture: Grade 8-A, 8-B, 9-A and 9-B with 20 students each and one approved test a week per subject.
// add returns nothing; mark(section, subject, week, student) gives the percentage, or -1 for "no test".
type fx struct {
	t    *testing.T
	a    *App
	now  time.Time
	secs [][2]string
	sid  map[[2]string][]int64
}

func newFx(t *testing.T) *fx {
	db, err := openDB(filepath.Join(t.TempDir(), "t.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	f := &fx{t: t, a: &App{db: db}, now: time.Date(2026, 11, 27, 12, 0, 0, 0, time.Local), sid: map[[2]string][]int64{}}
	f.secs = [][2]string{{"Grade 8", "A"}, {"Grade 8", "B"}, {"Grade 9", "A"}, {"Grade 9", "B"}}
	for _, s := range f.secs {
		for i := 0; i < 20; i++ {
			r := f.exec(`INSERT INTO students(frappe_id,roll_no,name,student_group,class_name,section) VALUES(?,?,?,?,?,?)`, fmt.Sprint(s, i), i+1, fmt.Sprint("S", i), groupLabel(s[0], s[1]), s[0], s[1])
			f.sid[s] = append(f.sid[s], r)
		}
	}
	return f
}

func (f *fx) exec(q string, args ...any) int64 {
	r, err := f.a.db.Exec(q, args...)
	if err != nil {
		f.t.Fatal(err)
	}
	id, _ := r.LastInsertId()
	return id
}

func (f *fx) teacher(id int64, name string) {
	f.exec(`INSERT INTO users(id,name,role,created_at) VALUES(?,?,'teacher','')`, id, name)
}

func (f *fx) test(sec [2]string, subject string, owner int64, date string, mark func(i int) float64) {
	id := f.exec(`INSERT INTO exams(class_name,section,student_group,category,sub_type,exam_date,subject_key,max_total,status,owner_id,created_at,locked_at,approved_at)
		VALUES(?,?,?,'Formative','FA1',?,?,100,'locked',?,?,?,?)`, sec[0], sec[1], groupLabel(sec[0], sec[1]), date, subject, owner, date+"T09:00:00Z", date+"T12:00:00Z", date+"T13:00:00Z")
	f.exec(`INSERT INTO exam_subjects(exam_id,subject) VALUES(?,?)`, id, subject)
	for i, s := range f.sid[sec] {
		f.exec(`INSERT INTO results(exam_id,student_id,subject,comps,total,updated_at,updated_by) VALUES(?,?,?,'[]',?,'',1)`, id, s, subject, mark(i))
	}
}

// ability: students differ, plus a little noise that differs per subject
func ability(base float64, salt int) func(int) float64 {
	return func(i int) float64 { return base + float64(i%10) - 4.5 + float64((i*7+salt)%5) - 2 }
}

func (f *fx) report(kind string, back int) map[string]any {
	out, err := f.a.insightSchool(kind, back, f.now)
	if err != nil {
		f.t.Fatal(err)
	}
	return out
}

func kinds(v any) string {
	s := []string{}
	for _, m := range v.([]map[string]any) {
		s = append(s, m["kind"].(string))
	}
	return strings.Join(s, ",")
}

func TestPeriodSpan(t *testing.T) {
	now := time.Date(2026, 1, 31, 9, 0, 0, 0, time.Local)
	for _, c := range []struct {
		kind     string
		back     int
		from, to string
		label    string
	}{
		{"week", 0, "2026-01-26", "2026-02-01", "26 Jan – 1 Feb"},
		{"week", 1, "2026-01-19", "2026-01-25", "19–25 Jan"},
		{"month", 2, "2025-11-01", "2025-11-30", "Nov 2025"},
		{"quarter", 0, "2026-01-01", "2026-03-31", "Q4 · Jan–Mar 2026"},
		{"quarter", 3, "2025-04-01", "2025-06-30", "Q1 · Apr–Jun 2025"},
		{"till_date", 0, "2025-04-01", "2026-03-31", "Session 2025-26"},
	} {
		if s := periodSpan(c.kind, now, c.back); s.From != c.from || s.To != c.to || s.Label != c.label {
			t.Errorf("%s -%d: %+v", c.kind, c.back, s)
		}
	}
}

// The same work in both weeks, but the second week tests the strong subject only: the plain average jumps, the verdict must not.
func TestSchoolMixIsNotProgress(t *testing.T) {
	f := newFx(t)
	f.teacher(1, "T1")
	f.teacher(2, "T2")
	for _, s := range f.secs {
		f.test(s, "Hindi", 1, "2026-11-17", ability(80, 1))
		f.test(s, "Maths", 2, "2026-11-18", ability(50, 2))
		f.test(s, "Hindi", 1, "2026-11-24", ability(80, 1))
	}
	f.test(f.secs[0], "Maths", 2, "2026-11-25", ability(50, 2))
	r := f.report("week", 0)
	s := r["school"].(map[string]any)
	if s["raw_change"].(float64) < 5 || math.Abs(s["fair_change"].(float64)) > 0.5 || s["verdict"] != "steady" {
		t.Fatalf("raw %v fair %v verdict %v", s["raw_change"], s["fair_change"], s["verdict"])
	}
	if !strings.Contains(kinds(r["leave"]), "mix") {
		t.Errorf("leave alone: %s", kinds(r["leave"]))
	}
}

func TestSchoolTeacherPatterns(t *testing.T) {
	f := newFx(t)
	subs := []string{"English", "Hindi", "Maths", "Science"}
	for si := range subs {
		f.teacher(int64(si*2+1), subs[si]+" one")
		f.teacher(int64(si*2+2), subs[si]+" two")
	}
	for w := 0; w < 4; w++ {
		for i, s := range f.secs {
			for si, sub := range subs {
				base := 65.0
				if sub == "Hindi" && i == 0 { // Hindi one: low in 8-A every week, normal in 8-B; week 2 is only just under the line
					base -= []float64{15, 15, 8, 15}[w]
				}
				if sub == "Science" { // low everywhere, two different teachers
					base -= 12
				}
				if sub == "Maths" && i == 2 && w == 3 { // Maths two: one bad week in 9-A
					base -= 25
				}
				date := time.Date(2026, 11, 2+7*w+si, 0, 0, 0, 0, time.Local).Format(dayFmt)
				f.test(s, sub, int64(si*2+1+i/2), date, ability(base, si))
			}
		}
	}
	r := f.report("week", 0)
	T := r["teachers"].(map[string]any)
	got := map[string]map[string]any{}
	for _, m := range T["atypical"].([]map[string]any) {
		got[m["teacher"].(string)+"/"+m["direction"].(string)] = m
	}
	h := got["Hindi one/below"]
	if h == nil || h["status"] != "continuous" || h["scope"] != "one_class" {
		t.Fatalf("Hindi one: %v", h)
	}
	p := h["patterns"].([]map[string]any)
	if len(p) != 1 || p[0]["class"] != "Grade 8-A" || p[0]["streak"] != 3 || p[0]["avg_gap"].(float64) > -8 {
		t.Errorf("Hindi one pattern: %v", p)
	}
	if got["Hindi two/below"] != nil || got["Maths two/below"] != nil {
		t.Errorf("a typical teacher or a one-off week was flagged")
	}
	for _, n := range []string{"Science one/below", "Science two/below"} {
		if got[n] == nil || got[n]["scope"] != "subject" {
			t.Errorf("%s should read as the subject, not the teacher: %v", n, got[n])
		}
	}
	fk, lk := kinds(r["focus"]), kinds(r["leave"])
	if !strings.Contains(fk, "subject") || !strings.Contains(fk, "teacher") || !strings.Contains(fk, "drop") {
		t.Errorf("focus: %s", fk)
	}
	if !strings.Contains(lk, "teacher") || !strings.Contains(lk, "one_off") {
		t.Errorf("leave: %s", lk)
	}
	if n := len(p[0]["points"].([]map[string]any)); n != 4 {
		t.Errorf("the near miss should still be shown: %d", n)
	}
	// two weeks is not yet "continuous"
	if n := len(f.report("week", 2)["teachers"].(map[string]any)["atypical"].([]map[string]any)); n == 0 {
		t.Errorf("two weeks running should be on watch")
	}
	for _, m := range f.report("week", 2)["teachers"].(map[string]any)["atypical"].([]map[string]any) {
		if m["status"] != "watch" {
			t.Errorf("after two weeks: %v", m)
		}
	}
}

func TestSchoolEmptyAndEdges(t *testing.T) {
	f := newFx(t)
	for _, k := range []string{"week", "month", "quarter", "till_date"} {
		if r := f.report(k, -1); r["headline"] != "No approved marks in this period yet." || r["period"].(map[string]any)["back"] != 0 {
			t.Errorf("%s: %v", k, r["headline"])
		}
	}
	if _, err := f.a.insightSchool("year", 0, f.now); err == nil {
		t.Error("an unknown period must be refused")
	}
	f.teacher(1, "T1")
	f.test(f.secs[0], "Hindi", 1, "2026-10-12", ability(60, 1))
	if p := f.report("week", -1)["period"].(map[string]any); p["from"] != "2026-10-12" || p["has_newer"] != true {
		t.Errorf("should open on the newest week with marks: %v", p)
	}
	// the first week of a session has nothing fair to compare with
	f.test(f.secs[0], "Hindi", 1, "2027-03-29", ability(60, 1))
	f.test(f.secs[0], "Hindi", 1, "2027-04-06", ability(30, 1))
	f.now = time.Date(2027, 4, 8, 12, 0, 0, 0, time.Local)
	r := f.report("month", 0)
	if r["compared_with"].(map[string]any)["new_session"] != true || r["school"].(map[string]any)["fair_change"] != nil {
		t.Errorf("new session: %v", r["compared_with"])
	}
}

func TestSchoolStudentsAndTillDate(t *testing.T) {
	f := newFx(t)
	subs := []string{"English", "Hindi", "Maths"}
	for si := range subs {
		f.teacher(int64(si+1), subs[si])
	}
	for m := 0; m < 4; m++ {
		for _, s := range f.secs {
			for si, sub := range subs {
				a := ability(60+4*float64(m), si)
				f.test(s, sub, int64(si+1), time.Date(2026, time.Month(8+m), 5+si, 0, 0, 0, 0, time.Local).Format(dayFmt), func(i int) float64 {
					if i == 3 && s[1] == "A" && s[0] == "Grade 8" { // one child slides while the class climbs
						return 70 - 15*float64(m)
					}
					return a(i)
				})
			}
		}
	}
	r := f.report("till_date", 0)
	s := r["school"].(map[string]any)
	if s["verdict"] != "up" || math.Abs(s["fair_change"].(float64)-8) > 1 || r["compared_with"].(map[string]any)["basis"] != "halves" {
		t.Errorf("session: %v %v", s["verdict"], s["fair_change"])
	}
	if r["students_total"] != 1 || r["students"].([]map[string]any)[0]["reason"] != "sliding" {
		t.Errorf("students: %v", r["students"])
	}
	if n := len(r["trend"].([]map[string]any)); n != 8 {
		t.Errorf("April to November is 8 months, got %d", n)
	}
	if m := f.report("month", 0); m["students_total"] != 1 {
		t.Errorf("month students: %v", m["students"])
	}
}
