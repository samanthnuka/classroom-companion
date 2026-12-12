# Implementation note

## Assumptions
- Teachers and students use Telegram; phones may be shared (one account can hold several students, or a teacher and a coordinator).
- One timezone per school (IST). No system messages from 9pm to 7am; a direct reply to someone's own message is sent at once.
- A day without a time means 8pm. "Friday" said on a Friday means next week.
- Telegram gives bots no read receipts, so "seen" means the student replied, tapped or opened the app.

## Domain and access model
School → classes (sections). A Telegram account is a **user**; **staff grants** (coordinator, or teacher of a class and subject) and **student records** attach to it by single-use invite. A student has one active enrolment, so moving section keeps their history. An assignment belongs to one teacher and one section and creates one **work** row per targeted student, which owns submissions, feedback, files and reminders.

Every check runs server-side in one file (`access.ts`), for the API and for every bot button; the Mini App's identity is verified from Telegram's signed data. Students see only their own work. Teachers manage the tasks they set, or those in their subject and section. Coordinators see their school's counts, teachers, sections and student records **read only** (each record opened is logged), and manage people: add, move, deactivate, transfer, delete, replace, or ask a teacher to cover (nothing moves until that teacher accepts).

## State model
Assignment: draft → published → cancelled. Work: assigned, acknowledged, in progress, blocked, submitted, needs revision, completed, cancelled, excused. Overdue is derived, not stored. Questions and upload problems are flags beside the state. Every change goes through one function and is compare-and-set.

## Reminder policy
Silent: nudge 4h after delivery. Due within 18h: reminder. Stuck 3h without a reply: check-in plus teacher escalation, never a deadline nag. Redo: after 24h. Overdue: one, nothing after 48h. Cover request unanswered: teacher after 24h, coordinator after 48h. At most 2 a day, 3h apart; quiet hours apply at send time. A teacher can run the job by hand with simulated time.

## Model versus rules
The model describes teacher messages, classifies student messages and words reminders. Code picks classes, does date arithmetic, checks permissions, changes state and sends. Output is schema-checked; below 0.6 confidence the person is asked; nothing reaches students until the teacher confirms.

## Failures handled
Model down or invalid (form, buttons, fixed wording); Telegram retries and double taps; duplicate files; a photo captioned “stuck” (not counted as finished); send failures with backoff; blocked bot; restarts; stale queued messages (worded at send time); wrong, used or expired codes; forged identity data.

## Next
A send queue, schema migrations, names removed before model calls, alerting on failures, consent and retention rules, an in-app file viewer, and a golden set built from real pilot messages. The README has the detail on records, section moves, covers, attachments and limits.
