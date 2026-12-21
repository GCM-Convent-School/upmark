package main

import (
	"encoding/json"
	"net/http"
)

// apiResplit lets a teacher change how a draft test's marks are split (parts and their maximums).
// Each new part may name the old part it continues ("from", an index into the old split). Marks in a continued
// part are kept, so renaming a part, changing its maximum or removing a different part never loses them; a mark
// that no longer fits a lowered maximum is dropped, and a new part starts empty. Absent / exempt marks stay.
func (a *App) apiResplit(w http.ResponseWriter, r *http.Request, u *User) error {
	e, _, err := a.examForUser(r, u)
	if err != nil {
		return err
	}
	if e.Status != "draft" {
		return conflict("This test is locked. Ask the administrator to send it back, then change the split.", nil)
	}
	if !u.IsAdmin() && e.OwnerID != u.ID {
		return forbidden("Only the teacher who started this test can change its split")
	}
	var req struct {
		Split      bool    `json:"split"`
		MaxTotal   float64 `json:"max_total"`
		Components []struct {
			Name string  `json:"name"`
			Max  float64 `json:"max"`
			From *int    `json:"from"`
		} `json:"components"`
	}
	if err := decode(r, &req); err != nil {
		return err
	}
	in := examReq{Split: req.Split, MaxTotal: req.MaxTotal}
	var from []*int
	for _, c := range req.Components {
		in.Components = append(in.Components, Component{Name: c.Name, Max: c.Max})
		from = append(from, c.From)
	}
	comps, err := validateExamConfig(&in)
	if err != nil {
		return err
	}
	if !in.Split { // one total: it continues the single part named in the request, if any
		from = nil
		if len(req.Components) == 1 {
			from = []*int{req.Components[0].From}
		}
	}
	total := 0.0
	for _, c := range comps {
		total += c.Max
	}
	tx, err := a.begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var st string
	if err := tx.QueryRow(`SELECT status FROM exams WHERE id=?`, e.ID).Scan(&st); err != nil || st != "draft" {
		return conflict("This test is locked.", nil)
	}
	type rrow struct {
		sid     int64
		subject string
		status  string
		comps   []*float64
	}
	var rows []rrow
	rs, err := tx.Query(`SELECT student_id,subject,status,comps FROM results WHERE exam_id=?`, e.ID)
	if err != nil {
		return err
	}
	for rs.Next() {
		var x rrow
		var cj string
		rs.Scan(&x.sid, &x.subject, &x.status, &cj)
		json.Unmarshal([]byte(cj), &x.comps)
		rows = append(rows, x)
	}
	rs.Close()

	if _, err := tx.Exec(`DELETE FROM exam_components WHERE exam_id=?`, e.ID); err != nil {
		return err
	}
	for i, c := range comps {
		if _, err := tx.Exec(`INSERT INTO exam_components(exam_id,idx,name,max_marks) VALUES(?,?,?,?)`, e.ID, i, c.Name, c.Max); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`UPDATE exams SET split=?, max_total=? WHERE id=?`, b2i(in.Split), total, e.ID); err != nil {
		return err
	}
	kept, dropped, cleared := 0, 0, 0
	for _, x := range rows {
		if x.status != "" { // absent / exempt: same status, blank parts
			blank, _ := json.Marshal(make([]*float64, len(comps)))
			if _, err := tx.Exec(`UPDATE results SET comps=? WHERE exam_id=? AND student_id=? AND subject=?`, string(blank), e.ID, x.sid, x.subject); err != nil {
				return err
			}
			continue
		}
		nc := make([]*float64, len(comps))
		sum, all, has := 0.0, true, false
		for i, c := range comps {
			if i < len(from) && from[i] != nil && *from[i] >= 0 && *from[i] < len(x.comps) {
				if v := x.comps[*from[i]]; v != nil {
					if *v <= c.Max {
						nc[i] = v
						sum += *v
						has = true
						kept++
					} else {
						dropped++
					}
				}
			}
			if nc[i] == nil {
				all = false
			}
		}
		if !has {
			cleared++
			if _, err := tx.Exec(`DELETE FROM results WHERE exam_id=? AND student_id=? AND subject=?`, e.ID, x.sid, x.subject); err != nil {
				return err
			}
			continue
		}
		cj, _ := json.Marshal(nc)
		var tot any
		if all {
			tot = sum
		}
		if _, err := tx.Exec(`UPDATE results SET comps=?, total=?, updated_at=?, updated_by=? WHERE exam_id=? AND student_id=? AND subject=?`, string(cj), tot, nowStr(), u.ID, e.ID, x.sid, x.subject); err != nil {
			return err
		}
	}
	if err := addTimeline(tx, e.ID, u.Name, "split_changed", map[string]any{"split": in.Split, "components": comps, "max_total": total,
		"old_split": e.Split, "old_components": e.Components, "old_max_total": e.MaxTotal, "entries_cleared": cleared, "marks_kept": kept, "marks_dropped": dropped}); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true, "entries_cleared": cleared, "marks_kept": kept, "marks_dropped": dropped})
	return nil
}
