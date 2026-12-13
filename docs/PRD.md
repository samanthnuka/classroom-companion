# Classroom Companion: one-page PRD

## Target user
**A Grade 8 subject teacher at Greenfield Public School, on a phone between classes.** Also students aged
13 to 14 and the coordinator, Meera.

## Problem
Homework goes out in a WhatsApp group per class. From the pilot pack:

- A teacher cannot tell "did not see it" from "did not do it".
- There is no time to read forty messages; they need to know who to talk to tomorrow.
- Changes get lost, two teachers set work the same night, a moved student's homework stays behind, and the
  coordinator cannot see who is slipping.

## Bet
A reliable **"Talk to" list** (who needs me, and why) is what a teacher would open every day. Capture must
be as easy as WhatsApp.

## Success metrics (proposed, against a week 1 baseline)

| Metric | Measured by | Week 4 target |
|---|---|---|
| **Teachers open the list** (north star) | `triage_viewed` | 3 of 5 school days |
| Silent work | no reply at the deadline | half of week 1 |
| Stuck student helped | `work_blocked` → teacher reply | by next school day |
| Language quality | golden set | 85% or more |

## MVP cut

**Core (the live scenario):** invite linking; assign, change and cancel in plain words or voice with a
relative deadline; students acknowledge, report progress, say stuck or hand in text, photo, file or voice;
reminders that treat stuck, silent and done differently; feedback; the Talk to list; the same state in the
Mini App; server-side access checks.

**Added because the pack describes it:** a moved student keeps their history and gets the new section's
tasks; a warning when two teachers set work the same night; one account for several students (sibling
phones); "can't send a photo" and "never got it" understood; read-only coordinator views and a Students tab.

**Added beyond the pack, first to drop:** covers (the teacher must accept; chased at 24 and 48 hours), so a
stuck child's alert has somewhere to go; people admin; the same screens in a browser tab; a **Both** button
for one subject in two sections.

**Cut, and why**

- Parent accounts, grades and marks: a second consent problem; a different job.
- A bot in the class group: children would see each other's replies.
- The system picking a covering teacher: a wrong guess reaches the wrong adult.

**Non-goals:** SSO, native apps, payments, school administration, multi-tenant scaling.

## Plan

| | Goal | Do | Move on when |
|---|---|---|---|
| **Week 1** | Is the loop used? | Core only, 8B Maths and English; parental consent; baseline; collect misreads | Teachers assign here; students linked |
| **Week 4** | Does the list change behaviour? | 8A and 8B, six teachers; tune reminders; Hindi and Telugu | North star met; silent work falling |
| **Week 12** | Ready for the school? | More grades; class trends; retention; queue, migrations, alerts | Weekly coordinator use; no privacy incident |
