# Sample logs

One line for each event the brief asks to see, captured from `npm run e2e` on 11 December 2026:
the real Worker on the local Workers runtime, with a fake Telegram, a scripted model and
fictional people. The deployed Worker writes the same shape (Cloudflare → the Worker → Logs,
or `npx wrangler tail`). Ids only: no message text and no student names.

```json
{"event":"assignment_created","at":"2026-12-11T07:32:48.967Z","schoolId":1,"classId":2,"assignmentId":1,"actorUserId":2,"detail":"Exercise 4.2, Q1 to Q8"}
{"event":"reminder_sent","at":"2026-12-11T07:32:49.159Z","schoolId":1,"assignmentId":1,"studentId":32,"detail":"blocked_checkin"}
{"event":"submission_received","at":"2026-12-11T07:32:49.187Z","schoolId":1,"classId":2,"assignmentId":1,"studentId":32,"actorUserId":3,"detail":"photo"}
{"event":"feedback_sent","at":"2026-12-11T07:32:49.240Z","schoolId":1,"classId":2,"assignmentId":1,"studentId":32,"actorUserId":2,"detail":"completed"}
{"event":"model_failure","at":"2026-12-11T07:32:49.350Z","schoolId":1,"actorUserId":2,"detail":"teacher_message: unavailable (HTTP 503: {\"error\":\"model is down\"})"}
```
