package main

import (
	"database/sql"
	"math"
	"net/http"
	"sort"
	"time"
)

// Monthly attendance. At the end of each month the class's teachers enter, for every student, the days present
// out of the class's working days. The report compares the month with the one before it. Attendance is kept in
// UpMark only (the SIS records daily attendance; this is the month-end summary teachers report to parents).

const (
	attGoodFrom = 90.0 // at or above: Good
	attLowBelow = 75.0 // below: Low (the usual minimum for exam eligibility); in between: Fair
)

func attTag(pct float64) string {
	switch {
	case pct >= attGoodFrom:
		return "good"
	case pct < attLowBelow:
		return "low"
	}
	return "fair"
}

func (a *App) attendanceRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/attendance", a.wrap("", a.apiAttendance))
	mux.HandleFunc("PUT /api/attendance", a.wrap("", a.apiAttendanceSave))
	mux.HandleFunc("GET /api/admin/attendance", a.wrap("admin", a.adminAttendance))
}

func validMonth(m string) (time.Time, bool) {
	t, err := time.Parse("2006-01", m)
	return t, err == nil
}

func prevMonth(m string) string {
	t, _ := validMonth(m)
	return t.AddDate(0, -1, 0).Format("2006-01")
}

func pct1(f float64) float64 { return math.Round(f*10) / 10 }

type attStudent struct {
	ID        int64    `json:"id"`
	Roll      string   `json:"roll_no"`
	Name      string   `json:"name"`
	Admission string   `json:"admission_no"`
	Present   *float64 `json:"present"`
	Pct       *float64 `json:"pct"`
	Tag       string   `json:"tag"`
	PrevPct   *float64 `json:"prev_pct"`
	Change    *float64 `json:"change"`
}

type attTrend struct {
	Month   string   `json:"month"`
	Avg     *float64 `json:"avg_pct"`
	Entered int      `json:"entered"`
}

// monthStats returns, for one class section and month: working days and each student's days present.
func (a *App) monthWorking(class, section, month string) int {
	var wd int
	a.db.QueryRow(`SELECT working_days FROM attendance_months WHERE class_name=? AND section=? AND month=?`, class, section, month).Scan(&wd)
	return wd
}

// apiAttendance returns one section's attendance for a month with each student's previous month and a class trend.
func (a *App) apiAttendance(w http.ResponseWriter, r *http.Request, u *User) error {
	q := r.URL.Query()
	class, section, month := q.Get("class_name"), q.Get("section"), q.Get("month")
	if _, ok := validMonth(month); !ok {
		return bad("Month must look like 2026-11")
	}
	if ok, err := a.canConduct(u, class, section); err != nil {
		return err
	} else if !ok {
		return forbidden("This class is not assigned to you")
	}
	prev := prevMonth(month)
	wd, pwd := a.monthWorking(class, section, month), a.monthWorking(class, section, prev)
	// Last month is found by admission number, so a student who changed class or session still compares with
	// their earlier attendance (each row remembers the working days it was out of).
	type prevAtt struct {
		present float64
		wd      int
	}
	prevByID, prevByAdm := map[int64]prevAtt{}, map[string]prevAtt{}
	pr0, err := a.db.Query(`SELECT s.id, s.admission_no, at.present, at.working_days FROM attendance at JOIN students s ON s.id=at.student_id WHERE at.month=? ORDER BY at.updated_at`, prev)
	if err != nil {
		return err
	}
	for pr0.Next() {
		var id int64
		var adm string
		var p prevAtt
		pr0.Scan(&id, &adm, &p.present, &p.wd)
		prevByID[id] = p
		if adm != "" {
			prevByAdm[adm] = p
		}
	}
	pr0.Close()
	rows, err := a.db.Query(`SELECT s.id,s.roll_no,s.name,s.admission_no,
		(SELECT present FROM attendance WHERE student_id=s.id AND month=?)
		FROM students s WHERE s.class_name=? AND s.section=? AND s.active=1 ORDER BY s.roll_sort,s.name`, month, class, section)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []*attStudent{}
	var sum, psum float64
	var entered, pentered, low, good, perfect, improved, declined int
	for rows.Next() {
		x := &attStudent{}
		var cur sql.NullFloat64
		rows.Scan(&x.ID, &x.Roll, &x.Name, &x.Admission, &cur)
		if cur.Valid {
			v := cur.Float64
			x.Present = &v
			if wd > 0 {
				p := pct1(v / float64(wd) * 100)
				x.Pct, x.Tag = &p, attTag(p)
				sum += p
				entered++
				switch x.Tag {
				case "low":
					low++
				case "good":
					good++
				}
				if v >= float64(wd) {
					perfect++
				}
			}
		}
		pa, ok := prevByAdm[x.Admission]
		if x.Admission == "" || !ok {
			pa, ok = prevByID[x.ID]
		}
		if ok {
			pw := pa.wd
			if pw == 0 {
				pw = pwd
			}
			if pw > 0 {
				p := pct1(pa.present / float64(pw) * 100)
				x.PrevPct = &p
				psum += p
				pentered++
			}
		}
		if x.Pct != nil && x.PrevPct != nil {
			c := pct1(*x.Pct - *x.PrevPct)
			x.Change = &c
			if c > 0 {
				improved++
			} else if c < 0 {
				declined++
			}
		}
		out = append(out, x)
	}
	sum1 := map[string]any{"total": len(out), "entered": entered, "low": low, "good": good, "perfect": perfect, "improved": improved, "declined": declined}
	if entered > 0 {
		sum1["avg_pct"] = pct1(sum / float64(entered))
	}
	if pentered > 0 {
		sum1["prev_avg_pct"] = pct1(psum / float64(pentered))
	}
	if entered > 0 && pentered > 0 {
		sum1["change"] = pct1(sum/float64(entered) - psum/float64(pentered))
	}
	// last six months of the class average, oldest first
	trend := []attTrend{}
	for i := 5; i >= 0; i-- {
		t, _ := validMonth(month)
		m := t.AddDate(0, -i, 0).Format("2006-01")
		var avg sql.NullFloat64
		var n int
		a.db.QueryRow(`SELECT AVG(at.present*100.0/m.working_days), COUNT(*) FROM attendance at JOIN students s ON s.id=at.student_id
			JOIN attendance_months m ON m.class_name=s.class_name AND m.section=s.section AND m.month=at.month
			WHERE s.class_name=? AND s.section=? AND s.active=1 AND at.month=?`, class, section, m).Scan(&avg, &n)
		tr := attTrend{Month: m, Entered: n}
		if avg.Valid {
			v := pct1(avg.Float64)
			tr.Avg = &v
		}
		trend = append(trend, tr)
	}
	var updated string
	a.db.QueryRow(`SELECT COALESCE(MAX(updated_at),'') FROM attendance WHERE month=? AND student_id IN (SELECT id FROM students WHERE class_name=? AND section=?)`, month, class, section).Scan(&updated)
	writeJSON(w, 200, map[string]any{"class": groupLabel(class, section), "month": month, "prev_month": prev, "working_days": wd, "prev_working_days": pwd,
		"students": out, "summary": sum1, "trend": trend, "updated_at": updated, "rules": map[string]any{"good_from": attGoodFrom, "low_below": attLowBelow}})
	return nil
}

// apiAttendanceSave stores the working days and every student's days present for a month.
func (a *App) apiAttendanceSave(w http.ResponseWriter, r *http.Request, u *User) error {
	var in struct {
		ClassName   string `json:"class_name"`
		Section     string `json:"section"`
		Month       string `json:"month"`
		WorkingDays int    `json:"working_days"`
		Entries     []struct {
			StudentID int64    `json:"student_id"`
			Present   *float64 `json:"present"`
		} `json:"entries"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	if _, ok := validMonth(in.Month); !ok {
		return bad("Month must look like 2026-11")
	}
	if in.Month > time.Now().Format("2006-01") {
		return bad("Attendance cannot be entered for a month that has not started")
	}
	if ok, err := a.canConduct(u, in.ClassName, in.Section); err != nil {
		return err
	} else if !ok {
		return forbidden("This class is not assigned to you")
	}
	if in.WorkingDays < 1 || in.WorkingDays > 31 {
		return bad("Working days must be between 1 and 31")
	}
	inClass := map[int64]bool{}
	sr, err := a.db.Query(`SELECT id FROM students WHERE class_name=? AND section=? AND active=1`, in.ClassName, in.Section)
	if err != nil {
		return err
	}
	for sr.Next() {
		var id int64
		sr.Scan(&id)
		inClass[id] = true
	}
	sr.Close()
	for _, e := range in.Entries {
		if !inClass[e.StudentID] {
			return bad("A student in the list is not in this class")
		}
		if e.Present == nil {
			continue
		}
		p := *e.Present
		if math.IsNaN(p) || p < 0 || p > float64(in.WorkingDays) {
			return bad("Days present must be between 0 and the working days (" + fmtNum(float64(in.WorkingDays)) + ")")
		}
		if math.Mod(p*2, 1) != 0 {
			return bad("Days present go in whole or half days")
		}
	}
	tx, err := a.begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := nowStr()
	if _, err := tx.Exec(`INSERT INTO attendance_months(class_name,section,month,working_days,updated_by,updated_at) VALUES(?,?,?,?,?,?)
		ON CONFLICT(class_name,section,month) DO UPDATE SET working_days=excluded.working_days, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
		in.ClassName, in.Section, in.Month, in.WorkingDays, u.ID, now); err != nil {
		return err
	}
	saved := 0
	for _, e := range in.Entries {
		if e.Present == nil {
			if _, err := tx.Exec(`DELETE FROM attendance WHERE student_id=? AND month=?`, e.StudentID, in.Month); err != nil {
				return err
			}
			continue
		}
		if _, err := tx.Exec(`INSERT INTO attendance(student_id,month,present,working_days,updated_by,updated_at) VALUES(?,?,?,?,?,?)
			ON CONFLICT(student_id,month) DO UPDATE SET present=excluded.present, working_days=excluded.working_days, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
			e.StudentID, in.Month, *e.Present, in.WorkingDays, u.ID, now); err != nil {
			return err
		}
		saved++
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true, "saved": saved})
	return nil
}

// adminAttendance is the school view for a month: every section's average against the month before, and which
// sections have not entered attendance yet.
func (a *App) adminAttendance(w http.ResponseWriter, r *http.Request, u *User) error {
	month := r.URL.Query().Get("month")
	if _, ok := validMonth(month); !ok {
		return bad("Month must look like 2026-11")
	}
	prev := prevMonth(month)
	type row struct {
		Class   string   `json:"class_name"`
		Section string   `json:"section"`
		Label   string   `json:"label"`
		Total   int      `json:"total"`
		Entered int      `json:"entered"`
		Avg     *float64 `json:"avg_pct"`
		Prev    *float64 `json:"prev_avg_pct"`
		Change  *float64 `json:"change"`
		Low     int      `json:"low"`
		Status  string   `json:"status"` // done | partial | none
		sum     float64
		psum    float64
		pn      int
	}
	rows, err := a.db.Query(`SELECT class_name, section, COUNT(*) FROM students WHERE active=1 GROUP BY class_name, section ORDER BY class_name, section`)
	if err != nil {
		return err
	}
	var list []*row
	idx := map[string]*row{}
	for rows.Next() {
		x := &row{}
		rows.Scan(&x.Class, &x.Section, &x.Total)
		x.Label = groupLabel(x.Class, x.Section)
		list = append(list, x)
		idx[x.Class+"\x00"+x.Section] = x
	}
	rows.Close()
	ar, err := a.db.Query(`SELECT s.class_name, s.section, at.month, at.present*100.0/COALESCE(NULLIF(at.working_days,0), m.working_days) FROM attendance at
		JOIN students s ON s.id=at.student_id LEFT JOIN attendance_months m ON m.class_name=s.class_name AND m.section=s.section AND m.month=at.month
		WHERE s.active=1 AND at.month IN (?,?) AND COALESCE(NULLIF(at.working_days,0), m.working_days) > 0`, month, prev)
	if err != nil {
		return err
	}
	for ar.Next() {
		var c, s, m string
		var p float64
		ar.Scan(&c, &s, &m, &p)
		x := idx[c+"\x00"+s]
		if x == nil {
			continue
		}
		if m == month {
			x.Entered++
			x.sum += p
			if p < attLowBelow {
				x.Low++
			}
		} else {
			x.pn++
			x.psum += p
		}
	}
	ar.Close()
	var tot, ent, done int
	var gsum, gpsum float64
	var gn, gpn int
	for _, x := range list {
		if x.Entered > 0 {
			v := pct1(x.sum / float64(x.Entered))
			x.Avg = &v
			gsum += x.sum
			gn += x.Entered
		}
		if x.pn > 0 {
			v := pct1(x.psum / float64(x.pn))
			x.Prev = &v
			gpsum += x.psum
			gpn += x.pn
		}
		if x.Avg != nil && x.Prev != nil {
			c := pct1(*x.Avg - *x.Prev)
			x.Change = &c
		}
		switch {
		case x.Entered == 0:
			x.Status = "none"
		case x.Entered >= x.Total:
			x.Status = "done"
			done++
		default:
			x.Status = "partial"
		}
		tot += x.Total
		ent += x.Entered
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Status != "done" && list[j].Status == "done" })
	sum := map[string]any{"sections": len(list), "done": done, "students": tot, "entered": ent}
	if gn > 0 {
		sum["avg_pct"] = pct1(gsum / float64(gn))
	}
	if gpn > 0 {
		sum["prev_avg_pct"] = pct1(gpsum / float64(gpn))
	}
	if gn > 0 && gpn > 0 {
		sum["change"] = pct1(gsum/float64(gn) - gpsum/float64(gpn))
	}
	writeJSON(w, 200, map[string]any{"month": month, "prev_month": prev, "sections": list, "summary": sum})
	return nil
}
