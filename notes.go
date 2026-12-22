package main

// Private notes a teacher keeps about a student: pick the student, write the note, keep the record.
// A teacher sees and edits only their own notes, and only for classes assigned to them. An administrator reads every
// note. Deleting hides a note but keeps the row, so the school's record is never lost.

import (
	"net/http"
	"strconv"
	"strings"
)

var noteCategories = []string{"General", "Academic", "Behaviour", "Parent contact", "Health", "Achievement"}

const noteMax = 2000

func (a *App) noteRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/notes", a.wrap("", a.apiNotesList))
	mux.HandleFunc("POST /api/notes", a.wrap("", a.apiNoteAdd))
	mux.HandleFunc("PUT /api/notes/{id}", a.wrap("", a.apiNoteEdit))
	mux.HandleFunc("DELETE /api/notes/{id}", a.wrap("", a.apiNoteDelete))
}

func validCategory(c string) (string, bool) {
	c = strings.TrimSpace(c)
	if c == "" {
		return "General", true
	}
	for _, k := range noteCategories {
		if strings.EqualFold(k, c) {
			return k, true
		}
	}
	return "", false
}

func cleanNote(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", bad("Write something in the note")
	}
	if len([]rune(s)) > noteMax {
		return "", bad("A note can be at most " + strconv.Itoa(noteMax) + " characters")
	}
	return s, nil
}

func (a *App) apiNotesList(w http.ResponseWriter, r *http.Request, u *User) error {
	q := r.URL.Query()
	where, args := ` WHERE n.deleted_at=''`, []any{}
	if !u.IsAdmin() || q.Get("mine") == "1" {
		where += ` AND n.author_id=?`
		args = append(args, u.ID)
	}
	if sid, _ := strconv.ParseInt(q.Get("student_id"), 10, 64); sid > 0 {
		where += ` AND n.student_id=?`
		args = append(args, sid)
	}
	if c, ok := validCategory(q.Get("category")); ok && q.Get("category") != "" {
		where += ` AND n.category=?`
		args = append(args, c)
	}
	if s := strings.TrimSpace(q.Get("q")); s != "" {
		like := "%" + strings.ToLower(s) + "%"
		where += ` AND (LOWER(n.body) LIKE ? OR LOWER(s.name) LIKE ?)`
		args = append(args, like, like)
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit < 1 || limit > 500 {
		limit = 300
	}
	rows, err := a.db.Query(`SELECT n.id,n.student_id,s.name,s.roll_no,s.admission_no,s.class_name,s.section,n.category,n.body,n.author_id,n.author_name,n.created_at,n.edited_at
		FROM student_notes n JOIN students s ON s.id=n.student_id`+where+` ORDER BY n.id DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, sid, aid int64
		var name, roll, adm, class, section, cat, body, author, created, edited string
		if err := rows.Scan(&id, &sid, &name, &roll, &adm, &class, &section, &cat, &body, &aid, &author, &created, &edited); err != nil {
			return err
		}
		out = append(out, map[string]any{"id": id, "student_id": sid, "student": name, "roll_no": roll, "admission_no": adm, "class_name": class, "section": section,
			"class": groupLabel(class, section), "category": cat, "body": body, "author": author, "author_id": aid, "created_at": created, "edited_at": edited, "mine": aid == u.ID})
	}
	writeJSON(w, 200, map[string]any{"notes": out, "categories": noteCategories, "max_chars": noteMax})
	return nil
}

// noteStudent loads a student and checks the user may write notes about them.
func (a *App) noteStudent(u *User, sid int64) (string, error) {
	var class, section, name string
	if err := a.db.QueryRow(`SELECT class_name, section, name FROM students WHERE id=?`, sid).Scan(&class, &section, &name); err != nil {
		return "", notFound("Student not found")
	}
	set, err := a.allowedSubjects(u, class, section)
	if err != nil {
		return "", err
	}
	if set != nil && len(set) == 0 {
		return "", forbidden("This student's class is not assigned to you")
	}
	return name, nil
}

func (a *App) apiNoteAdd(w http.ResponseWriter, r *http.Request, u *User) error {
	var in struct {
		StudentID int64  `json:"student_id"`
		Category  string `json:"category"`
		Body      string `json:"body"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	body, err := cleanNote(in.Body)
	if err != nil {
		return err
	}
	cat, ok := validCategory(in.Category)
	if !ok {
		return bad("Unknown category")
	}
	if in.StudentID < 1 {
		return bad("Choose a student")
	}
	if _, err := a.noteStudent(u, in.StudentID); err != nil {
		return err
	}
	res, err := a.db.Exec(`INSERT INTO student_notes(student_id,author_id,author_name,category,body,created_at) VALUES(?,?,?,?,?,?)`, in.StudentID, u.ID, u.Name, cat, body, nowStr())
	if err != nil {
		return err
	}
	id, _ := res.LastInsertId()
	writeJSON(w, 201, map[string]any{"id": id})
	return nil
}

func (a *App) noteOwner(id int64) (author int64, deleted string, err error) {
	err = a.db.QueryRow(`SELECT author_id, deleted_at FROM student_notes WHERE id=?`, id).Scan(&author, &deleted)
	if err != nil {
		return 0, "", notFound("Note not found")
	}
	return
}

func (a *App) apiNoteEdit(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	author, deleted, err := a.noteOwner(id)
	if err != nil {
		return err
	}
	if deleted != "" {
		return notFound("Note not found")
	}
	if author != u.ID {
		return forbidden("Only the person who wrote a note can change it")
	}
	var in struct {
		Category string `json:"category"`
		Body     string `json:"body"`
	}
	if err := decode(r, &in); err != nil {
		return err
	}
	body, err := cleanNote(in.Body)
	if err != nil {
		return err
	}
	cat, ok := validCategory(in.Category)
	if !ok {
		return bad("Unknown category")
	}
	if _, err := a.db.Exec(`UPDATE student_notes SET body=?, category=?, edited_at=? WHERE id=?`, body, cat, nowStr(), id); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}

func (a *App) apiNoteDelete(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	author, deleted, err := a.noteOwner(id)
	if err != nil {
		return err
	}
	if deleted != "" {
		return notFound("Note not found")
	}
	if author != u.ID && !u.IsAdmin() {
		return forbidden("Only the person who wrote a note, or an administrator, can delete it")
	}
	if _, err := a.db.Exec(`UPDATE student_notes SET deleted_at=?, deleted_by=? WHERE id=?`, nowStr(), u.Name, id); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true})
	return nil
}
