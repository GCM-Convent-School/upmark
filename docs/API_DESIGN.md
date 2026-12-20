# UpMark API Engine — design (v1 draft)

## 0. Where we are today

There is **no external API**. `/api/*` is the private backend of the UpMark web app:
cookie sessions (staff OTP, parent admission-no + last-4 of mobile), no API keys, no versioning,
no pagination or field selection, no webhooks. The nearest things are `GET /api/admin/analysis`
(tags per class/subject/teacher over N days) and `GET /api/reports/students`, both shaped for the UI.
Notifications exist only as in-app rows plus the parent weekly report.

The API engine is therefore a **new, thin, read-mostly layer** (`/v1/*`) over the same SQLite data and the
same "approved = locked" rule. It does not touch the marks-entry flow.

## 1. Principles

1. **Only approved data leaves.** Every marks/analytics endpoint reads `exams.status='locked'` only. Drafts never leak.
2. **One query core, many scopes.** Student, class, section and school endpoints share one aggregation engine; scope is a parameter, not a separate code path.
3. **Small payloads by default.** Summaries by default; row-level marks only with `include=`.
4. **Machine auth is separate from human auth.** API keys never grant UI access and UI sessions never grant API access.
5. **Idempotent, cursor-paged, cache-friendly** (ETag; locked data changes rarely).

## 2. Auth and access

| Mechanism | Used for |
|---|---|
| `Authorization: Bearer upk_live_…` API key | server-to-server (the school app, WhatsApp bot, BI tools) |
| One-click link token (below) | a parent/student opening their own view |

New table `api_keys(id, name, key_hash, scopes, class_limit, rate_limit, created_by, last_used_at, revoked_at)`.
Keys are shown once, stored hashed. **Scopes**: `marks:read`, `analytics:read`, `students:read`, `links:create`,
`webhooks:manage`, `export:bulk`. A key may be limited to classes/sections (`class_limit`) so a Grade-8 integration cannot read Grade 12.
Every call is logged to `api_audit(key_id, route, scope_params, rows, ms, ts)`. Admin UI page: create/revoke keys, see usage.

## 3. One-click sign-in link (by admission number)

Admission numbers are guessable, so the link is **minted by a trusted caller, not derived from the number**.

```
POST /v1/links            scope: links:create
{ "admission_no":"2024-0153", "audience":"parent", "landing":"report|marks|rank",
  "ttl_hours":72, "single_use":false, "lang":"hi" }
→ { "url":"https://upmark.school/#/l/<token>", "expires_at":"…" }
```

* Token = 32 random bytes, stored as hash only, bound to `student_id`, expiry, optional single-use.
* **Open → interstitial → exchange.** The URL shows a page that `POST /v1/links/exchange`s the token and sets a parent session, then strips the token from the address bar. A plain GET never consumes the token (WhatsApp/Gmail link previewers would otherwise burn single-use links).
* Session is the existing `parent_sessions` (read-only, one student). Siblings: a link may carry `siblings:true` to list them.
* Revocation: `DELETE /v1/links/{id}`, and auto-revoke when the parent mobile changes in the SIS.
* Rate limit per IP and per token; failed exchanges are logged.

## 4. Immediate notifications for approved tests

Today approval only creates an in-app teacher notification. Add an **event bus** on the existing `jobs` outbox (so retries, backoff and restart-safety are already solved).

Events: `exam.approved`, `exam.sent_back`, `correction.decided`, `weekly_report.published`, `student.at_risk` (see §7).

**Push (webhooks)** — `POST /v1/webhooks {url, events[], secret, filters{class,section,subject}}`.
Delivery: `POST` JSON, headers `X-UpMark-Event`, `X-UpMark-Delivery`, `X-UpMark-Signature: sha256=HMAC(secret, ts+"."+body)`,
retries with exponential backoff for 24h, then dead-letter visible in admin. Payload is IDs plus a tiny summary
(exam id, class, section, subject, date, max, avg, link to fetch details) — receivers pull details with their key, so no marks travel over webhook URLs.

**Pull (for receivers that cannot expose a URL)** — `GET /v1/events?after=<cursor>&types=exam.approved` ordered, durable for 30 days.

**Per-student parent message (optional, off by default)** — on `exam.approved`, enqueue one message per student containing a one-click link (§3). Policy toggle per class, quiet hours, language from the parent's preference. (Note: today's README says no WhatsApp/SMS of results; this is an explicit opt-in change for you to decide.)

## 5. Data endpoints

All are `GET`, JSON (or `format=csv`), all take the common query parameters in §6.

| Endpoint | Returns |
|---|---|
| `/v1/students/{admission_no}/marks` | every approved mark for the student (rows) |
| `/v1/students/{admission_no}/summary` | period summary + rank (see §5.1) |
| `/v1/classes/{class}/sections/{sec}/summary` | same shape, class/section level, plus per-student table (`include=students`) |
| `/v1/classes/{class}/summary` | all sections of a class |
| `/v1/school/summary` | school level: per class, per subject, per teacher |
| `/v1/exams` and `/v1/exams/{id}` | approved test list / one test with marks (`include=marks`) |
| `/v1/students` | roster (needs `students:read`; parent mobiles excluded unless `fields=` asks and scope allows) |
| `/v1/compare` | any two periods or two cohorts side by side |
| `/v1/export` | async bulk export job (`POST` → `GET job` → download file) |

### 5.1 Summary shape (identical at student / class / school level)

```json
{
  "scope": {"level":"student","admission_no":"2024-0153","class":"8","section":"A"},
  "period": {"from":"2026-11-20","to":"2026-12-20","days":30,"tests":14},
  "overall": {"avg_pct":71.4,"rank":9,"of":42,"percentile":79,"tag":"average",
              "absent_tests":1},
  "subjects": [{"subject":"Maths","avg_pct":64.0,"class_avg_pct":68.2,"best":88,"worst":41,
                 "rank":15,"trend":"+3.1"}],
  "comparison": {"previous_period":{"from":"…","to":"…","avg_pct":68.3,"rank":12,"delta_pct":3.1,"delta_rank":3},
                 "same_period_last_month":{…},"previous_batch":{"label":"Grade 8-A 2025","avg_pct":66.0,"delta_pct":5.4}},
  "series": [{"week":"2026-W47","avg_pct":69.0,"rank":10}]
}
```

Definitions to fix once (and document in the API): marks are normalised to **% of the test's max**; absent (`AB`) is excluded from averages but counted; excused (`EX`) is excluded from both; **rank = competition rank on mean % over the period within the class-section** (ties share a rank); percentile matches the parent report's formula so the numbers agree everywhere; performance tags reuse the existing `<40 / 40–75 / ≥75` thresholds.

**"Previous batch" comparison**: same class (and section optional) in the previous academic year over the same calendar window, joined on class name. Requires keeping prior-year data (UpMark's DB already retains locked exams) and a `cohort` label.

At class level add distribution (histogram bands), pass rate, top/bottom N, subject-wise spread (std dev), teacher-wise averages. At school level add per-class heat table and subject × class matrix.

## 6. Common query parameters (payload control)

| Param | Meaning |
|---|---|
| `days=30` or `from=&to=` | window (default 30d, max 366d) |
| `compare=prev_period,prev_month,prev_batch` | which comparisons to compute (default none) |
| `subject=Maths,Science`, `category=`, `teacher=`, `class=`, `section=` | filters (comma = OR) |
| `fields=avg_pct,rank` / `exclude=series` | whitelist/blacklist fields |
| `include=marks,students,series,components` | opt-in heavy blocks (default off) |
| `group_by=subject|week|month|teacher|exam` | aggregation axis |
| `limit=50&cursor=…` | pagination for lists |
| `format=json|csv|ndjson` | output |
| `min_tests=3` | suppress stats on thin data |
| `since=<timestamp>` | only items changed after (incremental sync) |

Responses are gzip, carry `ETag`/`304`, and `meta.generated_at`, `meta.data_through` (latest approved lock time) so consumers know freshness.

## 7. Further endpoints that unlock analysis (my recommendations)

Ranked by value for a school:

1. **Early-warning (`/v1/insights/at-risk`)** — students whose last 3 tests fall > X pts below their own baseline, or with rising absences; returns reason codes. Fires `student.at_risk` webhook.
2. **Movers (`/v1/insights/movers`)** — biggest risers/fallers by rank and by %, per class; both celebration and intervention lists.
3. **Subject-teacher effectiveness** — subject avg vs class's other subjects, controlled for test difficulty; teacher marking turnaround (draft → locked → approved days). Admin-only scope.
4. **Test quality** — per test: mean, spread, discrimination (top vs bottom quartile), % zeros, identical-mark clusters. Reuses the checks already run before approval; flags too-easy/too-hard tests.
5. **Component/skills breakdown** — the exam components (e.g. theory/practical, MCQ/written) give a skills profile per student and class without any new data entry.
6. **Conduct × marks** — merit/demerit points vs academic trend (data already in `conduct_points`); useful for pastoral reports.
7. **Absence patterns** — absent-on-test rate by student, weekday, subject (students avoiding particular subjects/days).
8. **Parent engagement** — report-seen rate by class (data already in `report_seen`); who never opens links.
9. **Cohort benchmarks and forecasts** — year-on-year same-test comparison, and a simple projection of term-end % from the trend (flagged as indicative).
10. **Grade distribution and pass/fail bands** under the grading scale, per subject, class, school.
11. **Data quality feed** — unsynced marks, corrections pending, students with no mobile, duplicate admission numbers.
12. **Saved reports and scheduled delivery** — define a query once (`/v1/reports`), email/webhook it weekly to a principal or HOD.
13. **Query by external id** — `admission_no`, SIS `frappe_id`, and UpMark id all resolvable (`?id_type=`), so integrations don't need a mapping table.

## 8. Build plan

| Phase | Scope | Notes |
|---|---|---|
| 1 | `api_keys`, auth middleware, rate limit, audit, `/v1/exams`, `/v1/students/{adm}/marks` | no analytics yet; proves the plumbing |
| 2 | Aggregation core + `summary` at student/class/school, filters, `compare`, CSV | single SQL core reused by all levels |
| 3 | Event bus on `jobs`, webhooks, `/v1/events`, signed deliveries, admin dashboard for deliveries | satisfies "immediate approved-test notifications" |
| 4 | One-click links + interstitial + parent session | needs a delivery channel decision (WhatsApp provider) |
| 5 | Insights endpoints (§7 items 1–5), async export | |

Tests: extend `tests/` with `api.mjs` (key scopes, class_limit enforcement, locked-only guarantee, pagination, webhook signature/retry, link single-use/expiry).

## 9. Decisions (settled 2026-12-20)

1. **Keys are created only in the app** (Admin → API keys). There is no API call that makes a key.
2. **Parent links are simple**: `<app address>/#/l/<admission_no>`. No signing, no expiry, nothing to rotate. The only guard against guessing is the sign-in brake (30 tries per 10 minutes per address). Opening the link signs the parent in to that child's weekly report.
3. **The API never messages parents.** The only thing UpMark sends is the staff sign-in code. Another school application consumes the data and decides what to send.
4. **Rank is across the whole class** (all sections).
5. **Comparison is with the previous period of the same length**, ending the day before the requested one starts (no previous-year data).
6. **Names and parent mobiles are returned** when the key has the `pii:read` scope; without it only the admission number and roll number are returned.

Built (phase 1): keys, scopes, class limit, rate limit, audit, `/v1` students/marks/summary, class and school summaries, exams list with `approved_since`, roster, links, CSV, ETag, gzip, admin page.
Built (phase 2): insights (teacher effectiveness, marking turnaround, test quality, subject effectiveness per class, parent engagement) at `/v1/insights/*`; panels in the portal (admin **Insights**, a teacher's own card on Today); public documentation at `/api/docs` with the OpenAPI spec at `/api/docs/openapi.json` (source: `web/openapi.json`, kept honest by `tests/api.mjs`, which calls every documented path).
Not built yet: webhooks and the event feed, and the insights not asked for yet (at-risk students, movers, absence patterns, conduct against marks).
