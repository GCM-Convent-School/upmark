package main

import (
	"encoding/json"
	"net/http"
)

// apiResplit lets a teacher change how a test's marks are split (parts and their maximums) once the admin has
// sent the sheet back with that permission. Marks already entered against the old parts cannot be carried over,
// so they are cleared (absent / exempt marks stay); the old and new split go on the timeline.
func (a *App) apiResplit(w http.ResponseWriter, r *http.Request, u *User) error {
	e, _, err := a.examForUser(r, u)
	if err != nil {
		return err
	}
	if e.Status != "draft" {
		return conflict("This test is locked. Ask the administrator to send it back.", nil)
	}
	if !e.Restructure && !u.IsAdmin() {
		return forbidden("The administrator has not allowed the split to be changed on this sheet")
	}
	if !u.IsAdmin() && e.OwnerID != u.ID {
		return forbidden("Only the teacher who started this test can change its split")
	}
	var in examReq
	if err := decode(r, &in); err != nil {
		return err
	}
	comps, err := validateExamConfig(&in)
	if err != nil {
		return err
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
	var cleared int
	tx.QueryRow(`SELECT COUNT(*) FROM results WHERE exam_id=? AND status=''`, e.ID).Scan(&cleared)
	if _, err := tx.Exec(`DELETE FROM results WHERE exam_id=? AND status=''`, e.ID); err != nil {
		return err
	}
	blank, _ := json.Marshal(make([]*float64, len(comps)))
	if _, err := tx.Exec(`UPDATE results SET comps=? WHERE exam_id=?`, string(blank), e.ID); err != nil {
		return err
	}
	if err := addTimeline(tx, e.ID, u.Name, "split_changed", map[string]any{"split": in.Split, "components": comps, "max_total": total,
		"old_split": e.Split, "old_components": e.Components, "old_max_total": e.MaxTotal, "entries_cleared": cleared}); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true, "entries_cleared": cleared})
	return nil
}
