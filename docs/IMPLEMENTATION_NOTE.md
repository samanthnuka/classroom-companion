# Implementation note

## Assumptions
- Teachers and students can use Telegram; phones may be shared (one account can hold several students, or a teacher and a coordinator).
- One timezone per school (IST); no system messages from 9pm to 7am, teachers included. A direct reply to someone's own message is sent immediately.
- A day without a time means 8pm. "Friday" said on a Friday means next week.
- Telegram gives bots no read receipts, so "seen" means the student replied, tapped or opened the app.

## Domain and access model
School → classes (sections). A Telegram account is a **user**; **staff grants** (coordinator, or teacher of a class and subject) and **student records** attach to it by single-use invite. Students have one active enrolment, so section moves keep history. An assignment belongs to a teacher and one section and creates one **work** row per targeted student, which owns submissions, feedback, files and reminders.

Every check is server-side in one file, for the API and every bot button. Students reach only their own work. Teachers manage tasks they set, or in their subject in that section, so co-teachers cannot edit each other's. Coordinators see their school's counts and rosters, and can open any teacher, section or student of their school **read only**, including the work and files (each student record opened is logged as `record_viewed`); they cannot change a task or write to a child from there. They add, move, make inactive, transfer or delete students, add, replace or deactivate teachers, and ask a teacher to cover a subject that has none; nothing moves until that teacher accepts, and the section's students are told. The Mini App's identity is verified from Telegram's signed data.

**Records.** A teacher's four Today numbers each open their students, and a tile per student opens a record (their tasks, what they handed in, the feedback, a log of what they did) limited to the sections and subjects that teacher has. The coordinator's Teachers tab shows a teacher exactly as the teacher sees it, then a section, then a student; her Students tab lists the whole school A to Z with section, subject and status filters, and a student's record shows each subject with its teacher. Every count on a card or chip is taken from the list it opens (one triage per scope; Talk to, On track and Not joined are separate groups, To review and No reply are marks on top), and a test taps every one in the real Mini App to check it. Once work is complete the student's app keeps a line, and the teacher's words for 7 days; everything stays for the teacher and the coordinator. Records and lists are built from a handful of queries, never one per student (a request has a budget of 50).

**A student who moves section** keeps what they handed in (their old open work is closed). In the new section they get its earlier tasks that were for the whole section and fell due in the last 30 days (40 at most), put on their list as **catch-up**, not overdue, and not chased by reminders. A task is left out when its subject matches and its title is the same as, or too like to tell from, something they already handed in (by words and numbers; unclear counts as like), and the teacher is shown which were left out and why. Every teacher of both sections is told once; the new teacher sees the student near the top of Talk to and a read-only list of their earlier work in that subject. A student made active again gets the same catch-up and the section's teachers are told. All by rules, no model, no query per student. A task may carry a chapter or topic, which the "already done" check reads like a title.

**Covers and leave.** A request to cover is reminded after 24 hours (the teacher) and 48 hours (the coordinator); it may have a last day, after which it ends in the school's calendar; a teacher made inactive may have an expected-back day that only reminds the coordinator. There is no start date.

## State model
Assignment: draft → published → cancelled. Work: assigned, acknowledged, in progress, blocked, submitted, needs revision, completed, cancelled, excused. Overdue is derived, not stored. Questions and upload problems are flags beside the state. All changes are compare-and-set.

## Reminder policy
Silent: nudge 4h after delivery. Cover request unanswered: teacher after 24h, coordinator after 48h. Due within 18h: reminder. Stuck 3h without a reply: check-in plus teacher escalation, never a deadline nag; both stop once the teacher answers. Redo: after 24h. Overdue: one, nothing after 48h. At most 2 a day, 3h apart. Quiet hours apply at send time. A teacher can run the job by hand with simulated time.

## Model versus rules
The model describes teacher messages, classifies student messages and words reminders and summaries. Code picks classes, does date arithmetic, matches names, checks permissions, changes state and sends. Output is schema-checked; below 0.6 confidence the person is asked; nothing reaches students until the teacher confirms.

## Failures handled
Model down or invalid (form, buttons, fixed wording); Telegram retries and double taps; duplicate files; a photo captioned “stuck” (not counted as finished); files are optional, limited in size and type, kept in Telegram and checked on every open; send failures with backoff; blocked bot; restarts; stale queued messages (written at send time); wrong, used or expired codes; forged identity data.

## Next
A send queue, schema migrations, names removed before model calls, alerting on failures, consent and retention rules, an in-app file viewer, and a golden set built from real pilot messages.
