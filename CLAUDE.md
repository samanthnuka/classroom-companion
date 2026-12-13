# Working in this repository

Telegram bot and Mini App on one Cloudflare Worker with D1. TypeScript, Hono, zod. No build step.
Read `README.md` for the product rules.

## Check every change
```bash
npm run typecheck && npm test      # fast
npm run e2e                        # the interview scenario on the real runtime
npm run eval                       # only after touching a prompt or model; needs LLM_API_KEY
```
One commit per change. Pushing to main deploys if the repository is connected in Cloudflare.

## Rules that must stay true
- Every permission decision goes through `src/domain/access.ts`. Ids from buttons, URLs and bodies
  are untrusted.
- Messages the system starts go through the outbox (`enqueue`), never `sendMessage` directly.
  That is where quiet hours, retries and de-duplication live.
- A work status changes only through `transition()` in `src/domain/work.ts`.
- The model describes and words; it never decides recipients, dates, permissions or state.
- Times are stored as UTC ISO strings and shown with `formatWhen` in the school's timezone.
- At most 50 database queries per request: batch writes, no query per student.

## Where things are
| Path | What |
|---|---|
| `src/policy.ts` | Reminder numbers |
| `src/domain/reminders.ts` | `decide()`: who gets what, as a pure function |
| `src/domain/status.ts` | Statuses, labels, allowed transitions |
| `src/domain/triage.ts` | The "Talk to" list |
| `src/llm/understand.ts` | Prompts and output schemas |
| `src/llm/typed-time.ts` | Hindi and Telugu days and times, read from what was typed |
| `src/telegram/` | Chat flows; `callbacks.ts` handles buttons |
| `src/messaging/render.ts` | Wording of queued messages |
| `src/api/routes.ts` | Mini App API |
| `public/app.js` | Mini App screens |
| `src/schema.ts` | Tables. `src/admin/setup.ts`: demo data |
| `test/helpers/harness.ts` | Drive the whole Worker in a test |

## Common changes
**Add a work status** (no migration needed, status columns have no CHECK):
`status.ts` (list, label, transition, `OPEN_STATUSES` if the student still owes work) → an action in
`work.ts` → how it is reached (a button in `render.ts` and `callbacks.ts`, or a student intent in
`understand.ts` and `student.ts`) → `triage.ts` and `reminders.ts` if it needs attention →
`STATUS_COLOUR` and `EVENT_LABEL` in `app.js` → a test. Some queries and screens list statuses by
hand: `grep -rn "in_progress\|excused" src public`.

**Change reminder policy:** numbers in `policy.ts`; new behaviour in `decide()`; update the README
table and `test/reliability.test.ts`.

**Another school:** the schema is already multi-school and the demo seeds two. To create one, add an
`addSchool` block in `seedDemo` (classes, coordinator and teacher invites, students), deploy, and run
`/setup` → First time: only the new school is created. Add an isolation test.

**Another quiet-hours or timezone rule:** `schools` row; logic in `src/lib/time.ts`.

**New column:** `applySchema` only creates missing tables. Add an `ALTER TABLE` guarded by try/catch
there, then run `/setup` → Reconnect.
