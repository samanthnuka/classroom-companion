# Classroom Companion: one-page PRD

## Target user
**A Grade 8 subject teacher at Greenfield Public School, on their phone between classes.**
Also: students aged 13 to 14, often on a shared phone, and the coordinator, Meera.

## Problem
Homework goes out in a WhatsApp group per class. From the pilot pack:

- "Half my class never replies. I cannot tell the difference between 'did not see it' and 'did not do it'."
- "I do not have time to read forty messages. I need to know who to talk to tomorrow morning."
- Changes get lost, two teachers set work the same night, a moved student's old homework stays in the
  old group, and the coordinator cannot see which classes are falling behind.

## Bet
A reliable **"Talk to" list** (who needs me, and why) is what a teacher would open every day. It is only
as good as the state behind it, so capture must be as easy as WhatsApp: type the task, confirm once.

## Success metrics (proposed targets, to be set against a week 1 baseline)

| Metric | How it is measured | Target by week 4 |
|---|---|---|
| **Teachers open the list** (north star) | `triage_viewed` per teacher | 3 of 5 school days |
| Silent work | still no reply at the deadline | half of week 1 |
| Help for a stuck student | `work_blocked` → teacher reply | by next school day |
| Cheap capture | task typed → Send tapped | under 1 minute |
| Language quality | golden set score | 85% or more |
| Guardrails | reminders per student per day; quiet-hour messages | at most 2; zero |

## MVP cut

**In:** invite linking; assign, change and cancel in plain words or voice; student replies, photos,
files and voice; reminders that treat stuck, silent and done differently; the Talk to list; feedback;
Mini App for teacher, student and coordinator; server-side access checks.

**Cut, and why:**

| Cut | Reason |
|---|---|
| Parent accounts | A second consent and identity problem |
| Files attached to a task | Text covers the pilot's examples |
| Grades and marks | A different job with higher stakes |
| Bot in the class group | Children would see each other's replies |
| One task to several classes | Two messages are cheap; a wrong-class post is not |
| Answering homework questions | The bot is not a tutor; the teacher answers |

**Non-goals:** SSO, native apps, design system, payments, school administration, multi-tenant scaling.

## Plan

| | Goal | Do | Move on when |
|---|---|---|---|
| **Week 1** | Is the loop used? | 8B, Maths and English. Parental consent. Baseline silent work. Collect misreads | Teachers assign here; most students linked |
| **Week 4** | Does the list change behaviour? | 8A and 8B, all six teachers. Tune reminders. Check Hindi and Telugu | North star met; silent work falling |
| **Week 12** | Ready for the school? | More grades; class trends for the coordinator; retention rules; queue, migrations, alerts | Weekly coordinator use; no privacy incident |

**Biggest risks:** students without Telegram (the list shows them but cannot reach them), teachers
keeping WhatsApp as well, and consent for minors.
