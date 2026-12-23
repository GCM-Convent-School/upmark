package main

// Private notes a teacher keeps about a student: pick the student, write the note, keep the record.
// A teacher sees and edits only their own notes, and only for classes assigned to them. An administrator reads every
// note. Deleting hides a note but keeps the row, so the school's record is never lost.

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

var noteCategories = []string{"General", "Academic", "Behaviour", "Parent contact", "Health", "Achievement"}

const noteMax = 2000

func (a *App) noteRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/notes", a.wrap("", a.apiNotesList))
	mux.HandleFunc("POST /api/notes", a.wrap("", a.apiNoteAdd))
	mux.HandleFunc("PUT /api/notes/{id}", a.wrap("", a.apiNoteEdit))
	mux.HandleFunc("DELETE /api/notes/{id}", a.wrap("", a.apiNoteDelete))
}

// noteYear is the academic session a note belongs to: the SIS's current year, or April–March when the SIS is not connected.
func (a *App) noteYear() string {
	if y := a.academicYear(); y != "" {
		return y
	}
	n := time.Now()
	start := n.Year()
	if n.Month() < time.April {
		start--
	}
	return strconv.Itoa(start) + "-" + strconv.Itoa(start+1)
}

// previousYear turns "2026-27" or "2026-2027" into the session before it, in the same style.
func previousYear(y string) string {
	a, b, ok := strings.Cut(y, "-")
	if !ok || len(a) != 4 || (len(b) != 2 && len(b) != 4) {
		return ""
	}
	y0, err := strconv.Atoi(a)
	if err != nil {
		return ""
	}
	if _, err := strconv.Atoi(b); err != nil {
		return ""
	}
	if len(b) == 2 {
		return strconv.Itoa(y0-1) + "-" + a[2:]
	}
	return strconv.Itoa(y0-1) + "-" + a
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
	if y := strings.TrimSpace(q.Get("academic_year")); y != "" && y != "all" {
		where += ` AND n.academic_year=?`
		args = append(args, y)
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
	rows, err := a.db.Query(`SELECT n.id,n.student_id,s.name,s.roll_no,s.admission_no,s.class_name,s.section,n.category,n.body,n.author_id,n.author_name,n.created_at,n.edited_at,n.academic_year
		FROM student_notes n JOIN students s ON s.id=n.student_id`+where+` ORDER BY n.id DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, sid, aid int64
		var name, roll, adm, class, section, cat, body, author, created, edited, year string
		if err := rows.Scan(&id, &sid, &name, &roll, &adm, &class, &section, &cat, &body, &aid, &author, &created, &edited, &year); err != nil {
			return err
		}
		out = append(out, map[string]any{"id": id, "student_id": sid, "student": name, "roll_no": roll, "admission_no": adm, "class_name": class, "section": section,
			"class": groupLabel(class, section), "category": cat, "body": body, "author": author, "author_id": aid, "created_at": created, "edited_at": edited, "academic_year": year, "mine": aid == u.ID})
	}
	// every session that has notes, plus the current one, so the dropdown always offers it
	cur := a.noteYear()
	years := []string{cur}
	if p := previousYear(cur); p != "" {
		years = append(years, p) // the session just ended is always selectable
	}
	if yr, err := a.db.Query(`SELECT DISTINCT academic_year FROM student_notes WHERE deleted_at='' AND academic_year<>'' AND academic_year<>? ORDER BY academic_year DESC`, a.noteYear()); err == nil {
		for yr.Next() {
			var y string
			yr.Scan(&y)
			if !slices.Contains(years, y) {
				years = append(years, y)
			}
		}
		yr.Close()
	}
	writeJSON(w, 200, map[string]any{"notes": out, "categories": noteCategories, "max_chars": noteMax, "academic_year": a.noteYear(), "academic_years": years})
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
		Year      string `json:"academic_year"`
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
	year := strings.TrimSpace(in.Year)
	if year == "" {
		year = a.noteYear()
	}
	if len(year) > 20 {
		return bad("Unknown academic session")
	}
	if in.StudentID < 1 {
		return bad("Choose a student")
	}
	if _, err := a.noteStudent(u, in.StudentID); err != nil {
		return err
	}
	res, err := a.db.Exec(`INSERT INTO student_notes(student_id,author_id,author_name,category,body,created_at,academic_year) VALUES(?,?,?,?,?,?,?)`, in.StudentID, u.ID, u.Name, cat, body, nowStr(), year)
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
