# Walkthrough: how it works, flow by flow

Each flow, mapped to its code. The README has the detail.

## The flows

1. **Join.** A code or link is for one person, single use, 14 days. A Telegram account is nobody until it redeems
   one. `src/telegram/onboarding.ts`, `src/domain/onboarding.ts`
2. **Assign.** The model describes the task (`interpretTeacher`); code picks the section, works out the date
   (`src/lib/time.ts`) and shows a draft. Nothing reaches students until the teacher sends it.
   `src/telegram/teacher.ts`, `src/domain/assignments.ts`
3. **Student reply.** Text, photo, file or voice becomes one of eleven intents; below 0.6 confidence the student gets
   buttons, not a guess. Status changes only through `transition()`, which applies only from an allowed status.
   `src/telegram/student.ts`, `src/domain/work.ts`
4. **Remind.** A cron runs every minute (`/remind` does it by hand). `decide()` says who gets what; the outbox sends
   it with quiet hours, retries and no duplicates. The model only words it; a fixed line is the fallback.
   `src/domain/reminders.ts`, `src/messaging/outbox.ts`
5. **Hand in and feedback.** The same message, file or text sent again is not a second hand-in. Feedback reaches the
   student in chat and in the Mini App. `src/domain/work.ts`
6. **Talk to.** Who needs the teacher tomorrow, and why: the morning list, `/today`, "who is at risk this week?".
   `src/domain/triage.ts`
7. **People change.** Students move; teachers are replaced or covered, and a cover starts only when the covering
   teacher accepts. `src/domain/admin.ts`, `covers.ts`, `transfer.ts`
8. **Access.** Every route and button asks `src/domain/access.ts`; ids in buttons, URLs and bodies are untrusted.

## Data

`enrolments` say who is in which section and keep the history of moves. `work` is one row per student per assignment
and holds the status; submissions, feedback and reminders hang off it. `outbox` holds messages waiting to go and
`events` is the log. All in [src/schema.ts](../src/schema.ts).

## Failure cases

- **Model down or unsure:** schema check, one retry, then buttons, the form or fixed wording; `model_failure` is logged.
- **Telegram sends an update twice:** each update id is recorded once; the repeat is logged as `duplicate_ignored`.
- **Restart or crash:** later work is a row in D1, so the next cron picks it up. A send claimed but never finished is
  claimed again after five minutes; a failed one is tried up to five times (a refusal by Telegram ends it at once),
  then logged as `send_failed`.
- **Wrong class or made-up id:** refused and logged as `access_denied`. A wrong invite code gets one plain answer;
  five in an hour pause that account.

## At 100 schools

One reminder pass reads at most 1,000 open items; the background job sends 20 messages a minute; briefings go one a
minute, so about 180 teachers fit; there is no migration system; the free AI allowance runs out. Next: a send queue,
paging per school, migrations, and alerts on `model_failure` and `send_failed`.

## Testing the language

`npm run eval` scores the real model on 85 messages (52 in Hindi or Telugu) when a prompt changes and every Monday, and
fails below 85%. It is an alarm, not a gate. The first 38 were tuned on; the 47 added since were not (two runs: 84 and
81 of 85). A pilot's first week adds real misreads.
