# Classroom Companion

A Telegram bot and Mini App that tells a teacher **who to talk to tomorrow morning, and why**.

Teachers type homework the way they would in a WhatsApp group. Students answer in their own words,
with a photo, a file or a voice note. The system keeps the state, nudges the right students at the
right time, and turns forty messages into one short list.

- Live: [@ClassroomCompanionSN_bot](https://t.me/ClassroomCompanionSN_bot) (the Mini App opens from the bot).
  Health: [/healthz](https://classroom-companion.samanthnuka.workers.dev/healthz)
- Product thinking: [docs/PRD.md](docs/PRD.md) · [docs/IMPLEMENTATION_NOTE.md](docs/IMPLEMENTATION_NOTE.md)
- How it works, flow by flow: [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md)
- Put it live: [docs/DEPLOY.md](docs/DEPLOY.md)
- Changing it: [CLAUDE.md](CLAUDE.md)

## Start here

**See the live scenario in about five minutes.** `/setup` → *First time* creates the fictional pilot school and
shows one invite link per person (the setup passphrase belongs to whoever deployed it; see
[Test accounts](#test-accounts)). Link Anita (teacher) and one student, and leave a second student unlinked.
Then follow cases 1 to 3 under [Representative test cases](#representative-test-cases): assign with a relative
date and change it; one student stuck and one silent, then `/remind` to run the reminders by hand; a
wrong-class action refused.

**Where to find each answer**

- Why this design, and what was cut: [PRD](docs/PRD.md) · [Chat or Mini App?](#chat-or-mini-app)
- Who can do what: [Domain and access model](#domain-and-access-model) · [Identity model](#identity-model)
- States and reminders: [State model](#state-model) · [Reminder policy](#reminder-policy)
- Model versus code, and how it is tested: [Where the model decides](#where-the-model-decides-and-where-code-does) ·
  [Testing the language understanding](#testing-the-language-understanding)
- What goes wrong and what you can see: [Failure handling](#failure-handling) · [Logs](#logs) · [Runbook](#runbook)
- How it was built, and how each flow works: [How AI was used, and where I overrode it](#how-ai-was-used-and-where-i-overrode-it) ·
  [Walkthrough](docs/WALKTHROUGH.md)
- What is missing: [Known limitations](#known-limitations)

## Chat or Mini App?

**Chat is for events and one-step actions. The Mini App is for state, scanning and decisions.**

| In the bot chat | In the Mini App |
|---|---|
| Teacher types or says a task, a change, a question; a photo or file sent with it goes to the students | Today: four tiles (**To review**, **Talk to**, **On track**, **Not joined yet**), each opening the list of students behind its number |
| Draft card: tick students, or keep the whole class → **Send** | Tasks: every student's status, submissions, feedback history. **Students**: a tile for every student of a section, and a record behind each |
| Student gets the task: **Got it / I'm stuck / I'll show it in class** | Student: a tile for each subject with the teacher's name, to do, done, feedback |
| Student replies in plain words, sends photos, files, voice | Coordinator: classes at a glance, add classes, people, quiet hours. **Teachers**: a tile for each, then their sections, then their students |
| Teacher answers a stuck student, in words or with a photo or file | Attach a file to a task, feedback or a reply; a student hands in a photo or PDF |
| Reminders, alerts, feedback, morning briefing; swipe to reply on an alert | A task form that works with no language model |
| Student asks what is pending; coordinator asks how each class is doing | 🔔 Alerts on every dashboard, with a number on the tab |

Why: teachers are on their phones between classes and students already live in chat. A message is the
fastest way to say something; a screen is the fastest way to understand where thirty students are.

Each person gets a dashboard made for them, in Telegram or in a browser tab (see *Dashboard in a browser*):
a teacher sees who to talk to, what is waiting for review and how each open task is going; a student sees
what to do next, a progress ring for the week and a five-step tracker on every task; the coordinator sees
each class at a glance. A person with a single role sees no switcher at all. It follows the light or dark
theme of Telegram or the browser and has a side menu on a wide screen.

**Subjects and alerts.** A student opens on **Subjects**: one tile per subject of their section with the
teacher's name, what is to do and when the next thing is due, and a red number for what is new or waiting
in that subject. A tile opens the subject (what is new, every task, what is waiting, what came back).
Every dashboard also has a **🔔 Alerts** tab with the same number, and a notification bar at the top of
its home screen with the latest three. See *Alerts* below.

## The one thing built to be great: the "Talk to" list

**Why this one:** the pilot's teachers say they "need to know who to talk to tomorrow morning".
**For:** a subject teacher on a phone between classes. **It worked if:** by week 4 teachers open it
on 3 of 5 school days (`triage_viewed` events) and silent work at the deadline is half of week 1's
([PRD](docs/PRD.md)).

Each morning (and on `/today` or "who is at risk this week?") a teacher gets the students to talk
to, most urgent first, with the reason. The brief asks for risk to be highlighted but sets no
priority rules, so these are our decisions. It separates what a WhatsApp group cannot:

| Order | Why the student is on the list |
|---|---|
| 1 | Stuck, and you have not replied |
| – | **Moved in** from the other section: new to you and behind on what the class has done (just under "stuck"; see below) |
| 2 | Asked a question |
| 3 | Cannot receive it: has blocked the bot |
| 4 | Said they never got it (it has been re-sent) |
| 5 | Overdue: saw it, never replied |
| 6 | Overdue: no sign they saw it |
| 7 | Overdue: started but not handed in, or still stuck after your reply |
| 8 | Says it is done but cannot send it |
| 9 | Due within 30 hours: no sign they saw it |
| 10 | Due within 30 hours: saw it, no reply |
| 11 | Stuck, you replied, there is still time |
| 12 | Redo asked for, not sent yet |

A student appears once, described by their most urgent task. Between equals, the one with more such
tasks comes first. Work leaves the list 7 days after its due time, unless the student is stuck or
waiting on you.

Students who have not joined are counted on one line of their own: in a new class that is most of
the roll. Anyone else who has not replied, with time still left, is named on a "No reply yet" line
and is never counted as on track. The same view says what students did in the last 24 hours.

The coordinator's home shows counts per class, and she can open a teacher, a section or a student from
there (see *Students, records and who can read them*). A class is marked **Falling behind** when under 60% of
the work that came due in the last 7 days has been handed in. Excused
work is left out, work sent back for a redo counts as not handed in, and pupils who have not joined
are counted. In chat, `/today` (or any message from a coordinator who teaches no class) gives the
same counts.

**A student who moved in** is put near the top for their new teachers (just under "stuck", above a
question), with "Moved in from 8A" and how many earlier tasks they still have to catch up on. It stays
while that earlier work is open and for two days anyway, and goes by itself after two weeks. The earlier
tasks are not also listed as "overdue": they fell due before the student came.

The list is computed by rules from stored facts ([src/domain/triage.ts](src/domain/triage.ts)).
The model only writes a one-or-two-line introduction, which is dropped if it names a student who
is not on the list.

## Students, records and who can read them

**Every number opens its people.** A teacher's Today has four tiles: **To review**, **Talk to**, **On track**
and **Not joined yet**. Each opens the students behind it, with the reason (a task handed in and waiting, the
most urgent thing, who has not replied, who has not joined yet; the coordinator sends their invite). A **Students** tab has a tile for every
student of the section (a teacher of two sections switches between them), searchable, with a state on each
(needs you, handed in, stuck, quiet, on track, not joined, moved in) and filters that say how many each will show.
Opening a tile gives the student's **record**: who they are and which sections they have been in, their **tasks**
(filter by status; what they wrote or sent, the feedback they got, the dates) and **Everything they did**, a log
from the first day.

**A number and its list are the same people.** A tile once said "1 on track" over an empty list: a student who had
handed work in was counted as on track and also listed under To review. The rule now: **Talk to**, **On track** and
**Not joined** are separate groups, so a student is in one of them; **To review** and **No reply** are marks that can sit
on top of any of them (a student with work handed in is under To review even if another subject has them stuck).
**On track** means they have work, nothing needs the teacher (not stuck, not overdue, nothing to redo), they have
answered or started what was sent, and nothing is waiting for the teacher to check. The home tile counts pieces of work
for To review (two things handed in by one student is two pieces; the list says "2 pieces of work from 1 student"),
and every other count is students. Saying it again does not count again: a student who is already stuck and tells the
bot, in words or by voice note, what part is confusing is the same one student and the same one task. The history gets
one "Stuck" line and then "Added detail", and the teacher is told what was added
([test/stuck-detail.test.ts](test/stuck-detail.test.ts)). All counts on a screen come from the same list the screen opens
(`triageOf` in [src/domain/triage.ts](src/domain/triage.ts)), and two test files hold the rule for every teacher,
every section and the coordinator: [test/numbers-match-lists.test.ts](test/numbers-match-lists.test.ts) against the
API, and [test/app-ui.test.ts](test/app-ui.test.ts), which runs the real Mini App in a fake page, taps every tile, chip
and tab, and compares the number on the button with the people on the screen it opens.

**What a teacher sees of a student.** Only students in a section they teach now, and only the tasks they
manage (their own subject): Farah sees Farah's English tasks, never Anita's Maths. A teacher of another
section, a student, or a stranger gets the same 404 as for a record that does not exist.

**Meera sees all of it, read only.** **Teachers** shows a tile per teacher (active, inactive or invited) with
their subjects and sections. Opening one shows that teacher's own four tiles, exactly as the teacher sees them
("view as"), the sections they take (with who they cover for and until when), then a section's students, then
a student, with a chip per subject to look at one teacher's tasks at a time. She cannot change a task or write
to a child from there. This is a deliberate widening: before it, the coordinator saw counts only. Each student
record she opens is written to the log as `record_viewed` (once an hour per student, so scrolling does not
flood it), and it is the same for every school: the coordinator of another school gets a 404.

**Meera's Students tab: everyone, at a glance.** One list of every student in the school, A to Z with letter
headings, the section on each tile, a search box and a short status on each (needs a word, work to review, no reply,
on track, not joined) with the share of tasks done and when they were last active. Filters narrow it: **Section**
(8A, 8B, 8C), **Class** (only once the school has more than one grade, so today it is not shown), **Subject** (every
number on the tiles then becomes that subject's: Maths done 1 of 2, rather than all subjects), **Show** (Talk to,
To review, No reply, On track, Not joined, each with its count) and **Order** (A to Z, or the students who need
attention first). Tapping a student opens the record with a **Subjects and teachers** card: each subject, who teaches
it now (or "No teacher right now"), how many are done, waiting for review, stuck or overdue; tapping a subject shows only
that subject's tasks. The class cards on her Classes tab and the section cards under each teacher carry the same
counts as chips, and tapping a chip opens exactly those students. Read only; every record she opens is logged.

**What a student keeps.** Once a teacher marks work **complete**, the student's app keeps one line (title,
subject, date, *Complete*) and a count, not the task, the answer or the attachments, and the teacher's words
stay beside the line for **7 days** (text only; the same rule applies to the Alerts tab). Work handed in and
waiting to be checked, and work sent back for a redo, stay in full. The teacher and the coordinator keep
everything. Code: [src/domain/records.ts](src/domain/records.ts), [src/domain/teachers.ts](src/domain/teachers.ts),
tests in [test/records.test.ts](test/records.test.ts).

**Cost.** A record, a list or a teacher's tiles is a handful of queries (6 to 18 measured; the whole school's
student list is 9), never one per student, because a request has a budget of 50. The tests print each endpoint's count
(`SHOW_COSTS=1 npx vitest run test/records.test.ts`).

## Architecture

```mermaid
flowchart TB
  chat["Telegram chats<br/>teacher and student"]
  app["Mini App<br/>teacher, student, coordinator"]
  subgraph worker["Cloudflare Worker"]
    hook["POST /telegram/webhook<br/>secret header, update_id dedupe"]
    api["/api<br/>Telegram initData signature check"]
    access["access.ts<br/>every permission decision"]
    domain["domain<br/>assignments, work, reminders, triage"]
    llm["llm<br/>schema check, one retry, fallback"]
    outbox["outbox<br/>quiet hours, retries, no duplicates"]
    cron["cron, every minute"]
  end
  db[("D1 (SQLite)")]
  model["Language model and speech to text<br/>Cloudflare Workers AI"]

  chat --> hook --> access
  app --> api --> access
  access --> domain
  hook --> llm --> model
  cron --> domain
  domain <--> db
  domain --> outbox --> chat
```

One Worker, one database, no queue service and no always-on server. Anything that must happen
later is a row in the database, so a restart loses nothing.

## Which model

Cloudflare's built-in models, called through the Worker's `AI` binding: `gpt-oss-120b` reads
messages and `whisper-large-v3-turbo` transcribes voice notes. No API key is needed. The free
allowance is 10,000 neurons a day; when it runs out, the bot falls back to buttons and the form.
Cloudflare says it
[does not train on this content](https://developers.cloudflare.com/workers-ai/platform/data-usage/).
Gemini was ruled out: its API terms do not allow apps that under-18s are likely to use.

To use another provider, set `LLM_API_KEY` (Groq by default, or any OpenAI-compatible API, or
Anthropic). See [.env.example](.env.example).

## Domain and access model

```mermaid
erDiagram
  SCHOOL ||--o{ SCHOOL_CLASS : has
  SCHOOL ||--o{ STAFF : grants
  USER ||--o{ STAFF : holds
  SCHOOL_CLASS ||--o{ STAFF : "teacher of"
  USER ||--o{ STUDENT : "signs in as"
  STUDENT ||--o{ ENROLMENT : has
  SCHOOL_CLASS ||--o{ ENROLMENT : has
  SCHOOL_CLASS ||--o{ ASSIGNMENT : has
  ASSIGNMENT ||--o{ WORK : "one per targeted student"
  STUDENT ||--o{ WORK : owns
  WORK ||--o{ SUBMISSION : has
  WORK ||--o{ FEEDBACK : has
  WORK ||--o{ REMINDER : has
```

A `USER` is a Telegram account. A `STUDENT` is a school record. They are separate on purpose: one
family phone can hold two siblings, and one adult can be a teacher and a coordinator.

| | Student | Teacher | Coordinator |
|---|---|---|---|
| Own tasks, submissions, feedback | read and act | | |
| Tasks they set, or in their subject in that class | | full | |
| Another subject's task in a shared class | | title and teacher only, in the same-day warning | |
| Who is in a section, and whether each has joined | | own classes | own school |
| Invite codes and links; adding students to a section; resetting a code | | | own school |
| A student's record: tasks, what they handed in, feedback, a log of what they did | the part above | students of their sections, their own subject's tasks | any student of own school, every subject (`record_viewed` is logged) |
| A teacher's dashboard as the teacher sees it, and their sections | | | own school, read only |
| Student work and submitted files | own; once complete, a line in a log (and the teacher's words for 7 days) | tasks they manage | read only, any student of own school (logged) |
| Files a teacher attached (to a task, feedback or a reply) | those on their own work | those on tasks they manage | read only, own school |
| A file chosen but not yet attached | only the person who chose it | only the person who chose it | |
| Class counts, teachers, quiet hours | | | own school |
| Accept or decline a request to cover a subject | | only the teacher it was put to | |
| Add, move, make inactive, transfer or delete students; add, replace, make inactive or delete teachers; ask a teacher to cover a subject | | | own school |
| Correct the spelling of a student's or teacher's name | | | own school |
| Correct her own name | | | herself only |

All of this is enforced in [src/domain/access.ts](src/domain/access.ts), on the server, for both
the API and every bot button. "Not yours" and "does not exist" return the same answer, and each
refusal is logged as `access_denied`.

### What the coordinator can change

Meera does this under **People** in the app. There is no "pause": a student is active, inactive or
transferred, and a teacher is active or inactive.

| Who | Action | What happens |
|---|---|---|
| Student | **Add** | She chooses the section (8A or 8B) while making the code. |
| Student | **Move** | To the other section. Work still owed in the old one is closed; what they handed in stays theirs. They get the new section's earlier tasks to catch up on, **except** work like what they already did. Every teacher of both sections is told. [Details below](#when-a-student-moves-section). |
| Student | **Make inactive**, **Make active** | Owes no work and gets no messages, and the bot says the account is not active. Nothing is deleted. Making them active again re-opens what is still due and brings in what the section set meanwhile, like a move (except work like what they already did); the teachers of the section are told. The teachers of the section are told when they are made inactive. |
| Student | **Transferred** | A transfer certificate (TC) was given: a date and an optional TC number or note. Like inactive, and the invite code stops working. The record stays. The teachers of the section are told. **Re-admit** brings them back with a fresh code, with the same catch-up and notice as for inactive. |
| Student | **Rename** | Corrects a spelling, in any state (active, inactive, transferred). Their invite shows the new name too. Two students of one section cannot have one name. |
| Student | **Delete** | Erases the student and all their work, answers and messages. For a record made by mistake. Needs a second tap. |
| Teacher | **Add** | Name, subject and sections. One invite link: it joins the teacher to every section chosen, with one tap (a code is kept per section underneath, and the others are used up when one is tapped). |
| Teacher | **Replace** | The old teacher loses access at once. The new name gets one invite link for all the sections and takes over the tasks. |
| Teacher | **Make inactive**, **Make active** | Loses access without being deleted. Tasks and history stay. Optionally the day they are **expected back**: Meera is reminded that day, once. Nothing changes by itself: they stay inactive until she makes them active. |
| Teacher | **Rename** | Corrects a spelling, for an active or inactive teacher or one who has not joined yet. A teacher is found by name, so it changes in one step everywhere the name is the key: every section they teach (so **Both** still works), which teacher the phone is showing, covers and cover questions, and the codes waiting for them. Two people in a school cannot have one name. |
| Teacher | **Delete** | Removes the teacher. What they set stays with the subject. |
| Coordinator | **Your name** (People → Settings) | She corrects her own name, which a teacher sees when she asks them to cover a subject. Only she can change it, nobody else's: not another coordinator's, and not a teacher's. The same rules as any name. |

Rename is tested in [test/rename.test.ts](test/rename.test.ts) (who is refused, names that are turned away, a teacher
renamed through covers, the phone's chosen teacher and **Both**) and, on the page, in
[test/app-ui.test.ts](test/app-ui.test.ts).

**A subject with no teacher.** A student's question or "I'm stuck" goes to whoever teaches that
subject in that section now. If nobody does, it is not sent to anyone. It waits (up to 3 days), and
Meera gets one short notice a day with no student names. The gap shows under **People → Teachers** as
soon as a teacher is made inactive, even before a task is open.

**Cover needs the covering teacher's yes.** Meera does not assign a cover: she **asks** a teacher of the
same subject from the other section. Nothing moves yet. That teacher gets:

- a **pop-up in the app and the browser dashboard** that has no close button. It says whose subject, for
  how long, and what it includes (open tasks, students, alerts waiting), with **Accept and take over** or
  **I can't take this**. It comes back until it is answered;
- the same question in the bot, with the same two buttons.

Only when they accept do the section's tasks, alerts and dashboard become theirs; the alerts that waited go
out to them; **every student of the section who has joined is told** who has the subject and until when
("Anita Rao is away, so Prakash Menon will take Maths for now, until Anita Rao is back"); and Meera hears
that it is done. If they decline, nothing changes and Meera is told so she can ask someone else. Only the
teacher it was put to can answer it, the first answer wins, and a question that is no longer needed (a new
teacher joined first) can no longer be accepted. Asking someone else, or **Take back**, withdraws the
question that was waiting.

**An unanswered question is chased**, once each: the teacher who was asked gets a reminder after **24 hours** (with the
same two buttons), and Meera is told after **48 hours** so she can ask someone else. Neither goes out once the question
is answered or taken back.

**A cover can have a last day.** Meera may give one when she asks ("until Fri 18 Dec"); the question and the students'
message say so. The cover ends when that day is over by the school's own calendar, the students and Meera are told, and
the subject has nobody again until she asks someone else. A cover without one lasts until a teacher joins or the teacher
returns, as below. There is no *start* day: a cover begins when the teacher says yes.

The cover ends by itself when a teacher of that subject joins the section or the teacher comes back (made
active), or its last day passes, or Meera ends it, or the covering teacher is made inactive. The students are told each time. A
covering teacher teaches the subject in both sections, so the Both button appears for them.

### When a student moves section

Moving a student does four things, all by rules (no model):

1. **What they did stays theirs.** Work they handed in or finished stays on their record. What they
   still owed in the old section is closed, as before.
2. **They get what the new section has already set.** Every published task for the whole section that
   fell due in the last **30 days** (at most **40**, the most recent first) is put on their list. Tasks
   still to come reach them the usual way; the ones that already fell due come in **one** welcome message,
   not one each, and show as **Catch up** (never "overdue" or "late") in the app.
3. **Nothing they have done is given again.** A task is left out when it is in the same subject and
   its title is the same as, or too like to tell from, something they handed in or finished in any section
   ([src/domain/similar.ts](src/domain/similar.ts)): the same words once filler such as "homework" and
   "worksheet" is dropped, or one inside the other, or at least half the words in common. Different
   numbers keep tasks apart ("chapter 5" and "chapter 6", "questions 1 to 8" and "9 to 15"). **When it is
   unclear it is left out**, because setting a task again takes the teacher a minute and doing one twice costs a
   child an evening. What was left out, and the task it looked like, is shown to the teacher.
4. **Every teacher of both sections is told**, once each, in their own subject's numbers: the new
   teachers how many earlier tasks are on the list (and how many are past due), how many were left out and
   why, and how many tasks the student finished in that subject before; the old teachers that the student has
   gone and that what they handed in stays on record. A teacher of both sections gets one message. The
   coordinator is not sent it.

The new teacher also gets the student near the top of **Talk to** ("Moved in from 8A") and a read-only
**What they did before** screen: titles and status of the earlier work **in their own subject**, what was put
on the list and what was left out. It never shows what the student wrote, and only a teacher of the section
the student is in now can open it. Reminders do not chase the earlier tasks: they fell due before the
student came, so they are the teacher's to follow up. A student who is made inactive or given a transfer
certificate also tells the teachers of the section they leave.

Making a student **active again** (after inactive or a transfer certificate) does the same, into the section Meera
chooses: the earlier tasks they missed are put on their list to catch up on, except work like what they already did,
and **the teachers of that section** are told ("is back in 8B"; the old section's are not, they were told when the
student left). The student's welcome says "welcome back" and their record says "Back in 8B".

**A chapter or topic on a task.** Optional, a few words ("Linear equations"), set on the task form. When two tasks'
topics are both given and differ, they are different work whatever their titles; when the topics are the same, tasks
whose titles look alone different are treated as alike (the numbers in the titles still keep "chapter 5" and
"chapter 6" apart). When one or neither has a topic, only titles are compared, as before.

## Alerts

One list per person, built on request from data that is already stored. It adds no table and sends nothing
by itself: the bot's messages are unchanged, this is what the app shows.

| For | What is in it | Where it goes |
|---|---|---|
| Student | A new task, a reminder, feedback (for a week after the work is complete), a redo request, a changed due date, a cancelled task, a message from the teacher, a task due within a day or overdue; who teaches a subject for now and when that ends; a welcome on moving in or coming back | The subject tile it belongs to, and the Alerts tab |
| Teacher | Someone stuck, a question, a student who says they never got it, a file that would not send, work handed in to check | The Alerts tab; opens that student's work |
| Coordinator | A subject with no teacher, a class falling behind. Counts and subject names only, never what a child wrote | The Alerts tab; the first goes to People → Teachers |

**What the number counts.** An item counts if it still waits on the person (a redo, something overdue or due
within a day, everything on a teacher's list) or happened since they last looked (a new task until they answer
it, a reminder, feedback, a change, a message). Looking is saved per person and per scope (a student, a
teacher, a school), in the `settings` table under `seen:<user>:<scope>`. Opening a subject marks only that
subject; opening Alerts marks all of it. What still waits keeps counting after they look, and stops when it
is dealt with. The feed looks back 21 days (open work always shows) and keeps at most 60 items.

**Access.** `GET /api/alerts?for=student:<id>|teacher|coordinator:<id>` checks `for` like any other id:
a student who is not yours, a teacher number on a phone with no teacher, or a school that is not yours is
the same 404 as a record that does not exist, logged as `access_denied`. A shared phone narrows a teacher's
list by the *Only <teacher>* choice in the same way as every other teacher screen. The number on the tab is
asked for once a minute and when the app comes back to the front, with `summary=1` (no list).
Code: [src/domain/alerts.ts](src/domain/alerts.ts), tests in [test/alerts.test.ts](test/alerts.test.ts).

## Attachments

**A file is never required.** A task, a reply and a hand-in all work with words alone: “a + b = c, a = 1,
b = 2, what is c?” needs no file. A file is an extra, and every screen says so.

| Who | Can attach | In the bot | In the Mini App |
|---|---|---|---|
| Teacher | To a new task | Send the photo or file with the task as its caption, or send it first and the task next, or press **📎 Add file** on the draft card (**🗑 Remove files** takes them off again) | **📎 Attach files** on the task form |
| Teacher | To a task that is already out | | **📎 Add file** on the task; students get it at once |
| Teacher | To feedback | After **Give feedback**, send the words, a file, or both | A file in the feedback box |
| Teacher | To a reply to a stuck student or a question | After **Reply** (or swipe to reply on the alert), send words, a file, or both; an album is one reply | A file in the **Message** box |
| Student | To an answer | Send the photo or file in the chat, as before | **Hand in an answer → 📷 Add a photo or file** (words are optional too) |

- **Where the bytes live.** In Telegram. A row in the `attachments` table is a `file_id`, a name and who may see
  it. Nothing is stored in D1 or in a bucket, so there is nothing to clean up on a schedule.
- **From the app.** The file is posted to `/api/uploads`, which hands it to Telegram (into the sender's own chat,
  silently) and gets a `file_id` back. A form then lists the ids it wants to attach. Up to 5 files each of up to
  10 MB, as photos, PDF, Word, Excel, PowerPoint, text or CSV (checked by ending, since browsers often leave the
  type blank), at most 40 a day per person. An upload nobody attached is forgotten after two days.
- **From the chat.** Whatever Telegram gives the bot. A file sent with no words waits 30 minutes in a tray for the
  next task. To put one on a draft that is already showing, press **📎 Add file** on its card first.
- **Delivery.** A task's files follow its message as separate messages through the same outbox, so quiet hours,
  retries and de-duplication apply and a retried form never sends a file twice. A file added to a task that is
  already out goes only to students who still have it open; a cancelled task sends none.
- **Access.** Opening a file (`GET /api/attachments/:id/file`) is checked like any other id, in
  [src/domain/access.ts](src/domain/access.ts): the teacher who manages the task, or a student who has that work,
  and for feedback and replies the student it was written to. The coordinator of the school may open them, read only. A stranger's id is the
  same 404 as one that does not exist, logged as `access_denied`. The table is created on first use, so a deploy
  needs no setup step.

Code: [src/domain/attachments.ts](src/domain/attachments.ts); tests in
[test/attachments.test.ts](test/attachments.test.ts) (app and rules) and
[test/attachments-chat.test.ts](test/attachments-chat.test.ts) (the bot), and the end-to-end run uploads a 9 MB PDF.

## Identity model

- A Telegram account is **nobody** until it redeems a code (`CC-XXXX-XXXX`) or its invite link.
- A code is for one person, single use, valid 14 days, and shows *"You are joining as … Is that
  you?"* before linking. This catches a code handed to the wrong child or class. A teacher of two
  classes gets one code per class.
- "No, that's not me" tells the class teachers. Five wrong codes in an hour pauses that account.
  Someone who taps their own link again, or "Yes" twice, is told they are already linked and it
  does not count as a wrong code.
- Names come from the school roster, never from the Telegram profile.
- Siblings on one phone: `/switch`. Replying to a task, reminder or feedback message always acts on
  the child it was about. Text typed after a teacher taps *Give feedback* or *Reply* stays the
  teacher's, whatever `/switch` says.
- One account holding several teachers (a one-phone demo) also gets *Only <teacher>* in `/switch`. The Mini App's
  role list has the same choice: one entry per teacher, and it opens on the first. There is no combined "all
  teachers" screen, and no separate "Who's studying?" picker: the same list at the top switches between
  siblings. The app tells the API which one it shows (`x-teacher`); the header only narrows what the account
  already holds. It then sees and changes that teacher's classes and subjects, nothing else. A link to a task
  (`?assignment=`) opens as the teacher the task belongs to. A real teacher or student has one account of their
  own and never sees the list.
- **Sections never share a task.** The same homework for 8A and 8B is two tasks. A teacher of both is
  asked which, can move the draft between the two before sending, and sees them listed apart. A
  change that could apply to either asks which one.
- **Both** is for one teacher who takes the same subject in two sections (Farah Khan, English, and
  Pooja Mishra, Hindi). It sits beside 8A and 8B on the class question and on the draft, and makes a
  task for each section from one message ("8A and 8B: …" does the same). They share one card and one
  send, to the whole of each section, and stay two tasks: own students, replies and reminders. Naming
  students means choosing one section. The Mini App's new-task form has the same *Both* choice (it sends
  both classes, and the server checks them with the same rule). Anyone else gets no Both, and a made-up one is refused and
  logged. Two Maths teachers on one phone (Anita in 8B, Prakash in 8A) are not one teacher. The rule
  is `bothSections` in [src/domain/access.ts](src/domain/access.ts), found from the teacher's name and
  subject in the school roster, so it follows whoever teaches that way, not two fixed names.
- Lost phone or wrong person: reset the link in the Mini App; the old link stops working.
- The Mini App sends Telegram's signed `initData`; the server checks the HMAC and age (24 hours).
- **Dashboard in a browser** (`/dashboard`, or *Open full dashboard* in the app): a browser has no `initData`, so
  the bot or the app makes a link that works **once, for 10 minutes**, signed with the bot token and carried in the
  URL fragment (no server or log sees it). The page trades it for an `HttpOnly`, `Secure`, `SameSite=Strict`
  cookie that lasts 8 hours and goes only to `/api`; changes made with it must carry a header only the app's own
  page can add. A cookie cannot make further links, and everything after sign-in is the same permission check.
  Used links are remembered for a day (`settings`, no schema change) and then forgotten.

## State model

An **assignment** is `draft → published → cancelled`. A change after publishing keeps the status,
bumps a version and tells students who already received it. Each student's **work** has its own state:

```mermaid
stateDiagram-v2
  [*] --> assigned
  assigned --> acknowledged: got it
  assigned --> in_progress: working
  acknowledged --> in_progress: working
  in_progress --> blocked: stuck
  blocked --> in_progress: unstuck
  assigned --> submitted: sends work
  in_progress --> submitted: sends work
  blocked --> submitted: sends work
  submitted --> completed: teacher accepts
  submitted --> needs_revision: redo
  needs_revision --> submitted: sends again
  assigned --> completed: received in class
  assigned --> cancelled: task cancelled
  assigned --> excused: moved, made inactive or transferred
```

The diagram shows the usual paths; the exact rules are the table in
[src/domain/status.ts](src/domain/status.ts). Differences from the brief's list, and why:

- **Overdue is not stored.** It is "still open and past the due time", so it can never be stale.
- **Draft and cancelled belong to the assignment**; a cancellation then closes the open work.
- **`excused` was added** for a student who changes class, is made inactive or is transferred before
  finishing. Making them active again puts work that is still due back to `assigned`.
- **Flags** (asked a question, cannot send it, asked for it again) sit beside the status, because
  they do not change how far the work has got.

Every change is a compare-and-set (`UPDATE … WHERE status IN (…)`), so a double tap or a Telegram
retry cannot apply twice.

## Reminder policy

The numbers are in one file: [src/policy.ts](src/policy.ts).

| Situation | What happens |
|---|---|
| No reply, 4 hours after delivery | One gentle "did you see this?" |
| Due within 18 hours, no reply / started | A due-soon reminder (wording differs) |
| Said "stuck", no teacher reply for 3 hours | A supportive check-in to the student **and** an alert to the teacher. Never a deadline nag |
| Said "stuck" and the teacher has replied | No check-in and no deadline nag. Saying "still stuck" alerts the teacher again |
| Asked a question | They have replied: no "did you see this?" |
| Said it is done but cannot send it | No reminders; the teacher is told, and can mark it received in class |
| Redo requested, nothing for 24 hours | One nudge |
| Past due | One "send what you have, or say what stopped you"; nothing after 48 hours |
| Submitted, completed, cancelled, excused | Nothing |
| Not linked, or blocked the bot | Nothing to the student; shown to the teacher |
| Fell due before the student joined the section (they moved in) | Nothing: the teacher follows up. Tasks set after they joined are chased as usual |
| The task message is still waiting (quiet hours) | No nudge until it has been sent |
| A request to cover a subject, no answer for 24 hours | The teacher who was asked is reminded once, with the same two buttons |
| ...and still none after 48 hours | The coordinator who asked is told once, so she can ask someone else |
| A cover's last day is over / a teacher's expected-back day comes | The students and the coordinator are told / the coordinator is reminded. Nothing else changes |

The cover reminders (`coverNudgeAfterHours` 24, `coverEscalateAfterHours` 48) and how long the teacher's words stay in a
student's app (`feedbackVisibleDays` 7) are in the same file, as are the catch-up numbers: `catchUpDays` (30), `catchUpMax` (40), `movedInDays` (14: how long a
moved student can be on the Talk to list) and `movedInSettleDays` (2: how long they are there even with nothing open).

Limits: at most 2 a day per student across all subjects, at least 3 hours apart, one of each kind
per due date (a new due date resets this). When limits bite, the most urgent kind wins.

**Quiet hours** (default 21:00 to 07:00, per school) hold every message the system starts,
including teacher alerts. Messages are written when they are *sent*, so one held overnight carries
the latest due date, and one for a cancelled task is dropped. A reply to something a person just
typed is sent straight away.

**Run it by hand** (while `DEMO_MODE` is on): a teacher sends `/remind` or uses the card on the
Today tab, and picks now, +5 h, +20 h, +30 h or +3 days. The result says who was nudged and why
others were not.

## Where the model decides, and where code does

| Step | Model | Code |
|---|---|---|
| Teacher message | Intent, title, instructions, what was *said* about the deadline, names, which open task | Picks one section (only theirs; asks which when two are named, or offers Both to a teacher of the same subject in each; says if a listed class is not theirs), calculates the date, matches names to the roster, shows a draft where the teacher can tick students |
| Student message | One of eleven intents, which task, a short note | Acts only at confidence 0.6 or more; otherwise offers buttons. Applies state rules |
| Reminder | One line of wording with `{name}` | Decides who and when. Rejects wording with dates or times; falls back to a fixed line |
| Morning briefing | A short introduction | Builds the list. Rejects an introduction that names someone not on it |
| Voice note | Transcript | Shows it back to the sender (“🎙 I heard: …”, a long one cut short), so a misheard word is seen. If it fails, the voice note itself is kept |
| Photo or file | Reads the caption, if there is one | Counted as finished work unless the caption says stuck or asks something; then the file is kept for the teacher and one tap submits it. With several tasks open it asks which, and keeps every page sent meanwhile; typing the task name works as well as tapping |

How bad output is contained:

- Replies must parse and match a schema (zod); one retry with the error, then a fallback.
- Intents are a fixed list. There is no "do whatever the text says" path.
- Message text is passed as data to describe. Even a successful prompt injection can only pick one
  of those intents, which code then checks against the sender's permissions.
- Nothing reaches students until a teacher confirms.
- Data sent to the model is minimal: no rosters, no other student's work. Names are sent only when
  someone types them, or in the morning briefing for students already on that teacher's list.

**Submitted files** are chosen by students, so only plain images and audio are shown in the app;
anything else is sent as a download and cannot run in it.

**Defaults the code applies:** a day with no time means 8:00 pm; "evening" is 6:00 pm; "Friday"
said on a Friday means next week; "next Friday" offers a one-tap "I meant a week later". The live
model has missed typed words, so code reads these from the message itself: "next", a clock time ("by
Thursday 6pm"), a part of the day ("tomorrow evening") and today's own day name ("due Monday", said
on a Monday, is next week). It also cuts a leftover "bring it day after" from the task text, so that
moving the date later cannot leave the instructions saying otherwise. A day a month does not have is
never moved to the next month's 1st or 2nd: "the 31st", said in November, means 31 December, and a
date that does not exist ("30 February") is asked again.

The same is done for Hindi and Telugu ([src/llm/typed-time.ts](src/llm/typed-time.ts)), in Roman letters or the
language's own script: a day (aaj, kal, parso, ivvala, repu, ellundi, or a weekday name), a part of the day (subah,
dopahar, shaam, raat; udayam, madhyahnam, sayantram, ratri), a number with "baje" or "gantalaku", and "by" (tak,
se pehle, varaku, lopu). "aaj shaam 6 baje tak" is today 6:00 pm whatever the model made of it, and a number with
"baje" is never "that many hours from now". Narrow on purpose: with no part of the day, an hour that does not go with
it ("2 in the evening"), two different times in one message, or "6 baje" with no day and no "by", the code leaves it
to the model, or asks "When is it due?". Hours spelled out ("paanch baje") are not read, and neither is Telugu
"gantalu" ("6 gantala lopu" means within six hours). A Hindi or Telugu weekday said on that weekday means next
week's, as in English, and "aaj" keeps today.

### Testing the language understanding

- `npm test` uses a scripted model, including broken, hostile and low-confidence replies. It also checks the golden
  set itself, with no model ([test/golden-set.test.ts](test/golden-set.test.ts)): only keys the scorer reads (a
  misspelt one would be ignored), real intents, and every expected date a real day with the right weekday that equals
  what the app's own calendar code gives for the words.
- `npm run eval` scores the **real** model on [evals/cases.json](evals/cases.json) (89 messages: 34 in English, 35 in
  Hindi or Hinglish and 20 in Telugu, in Roman letters and in their own script, including the pilot pack's examples)
  and fails below 85%. It calls the model over HTTP, so it needs `LLM_API_KEY`; it does not go through the `AI`
  binding. Nine messages are marked `guard`: they are built to catch a *confident* wrong reading, such as "not done
  yet" taken as done, `kal` or `parso` (each can also mean the past) taken as a past day, or "no homework today"
  taken as a task. For those, being unsure is a pass and a confident wrong reading is not.
- The same check runs by itself on GitHub ([.github/workflows/eval.yml](.github/workflows/eval.yml)): when
  `src/llm`, `src/lib/time.ts` or `evals` change on `main`, every Monday morning (India time) to catch a model
  that changed underneath us, and on demand from the Actions tab. It needs three repository secrets:
  `LLM_API_KEY` (a Cloudflare API token, made at Workers AI → Use REST API), `LLM_BASE_URL`
  (`https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1`) and `LLM_MODEL`
  (`@cf/openai/gpt-oss-120b`, the model the app itself uses). Pointed at Cloudflare's address, the eval sends
  the same request the app's built-in model gets. Without the secrets it says what is missing and does
  nothing. Below 85% it fails, and the run summary lists the messages it misread. Its first run, on
  13 December 2026, scored 38 of 38. After 47 Hindi and Telugu messages were added, with no change to a prompt, two
  runs on 14 December scored 84 of 85 and 81 of 85; the 44 student messages passed both times. What was missed,
  and what was done about it, each proved by running the message again from the Actions tab (below), 6 to 20 times:
    - "aaj shaam 6 baje tak" (by 6 this evening). Run 8 times, the model was right 0 times: "6 hours from now" three
      times, no deadline four times, next Monday once. The code now reads Hindi and Telugu days and clock times
      itself (above). Now: 6 of 6, and 18 of 18 for three more ways of typing a time (`kal subah 9 baje tak`, the
      same in Devanagari, and a Telugu one).
    - "aaj koi homework nahi dena hai" and "ivvala homework ledu" (no homework today) were read as a cancel: 3 times in
      28 tries (Hindi 1 of 10, Telugu 2 of 10, an English version 0 of 8). The teacher is then asked "Cancel …? Yes /
      Keep it", and nothing is cancelled unless she taps Yes. One line in the teacher prompt now says what a cancel is
      (a task she names) and that "no homework today" is "other". Now: 0 in 60 tries (20 of each). That is a small
      sample and the model varies, so read it as a good sign, not a guarantee.
    - The Hindi "lab report is due Monday, forget the diagram" passed 5 of 8. Twice the model read Monday, said on a
      Monday, as today, because the English rule for that did not know "somvar"; the same code now does. Once its
      answer ("Write up the experiment. Do not include a diagram.") was right and my diagram pattern marked it wrong;
      the pattern now reads a sentence at a time, with a test. Now: 6 of 6.

  These stay in the set as checks that they do not come back. A teacher sees the time or the change
  before anything is sent.

  A full run of all 89 messages on `main` after both fixes scored 88 of 89 (teacher 44 of 45, student 44 of 44).
  The one miss was "agle somvar tak paryavaran par anuched likhna hai" (by next Monday): the date came out right
  (Mon 21 Dec, 8:00 pm) but without the "next" flag, so the draft would not offer "I meant a week later". Neither fix
  touches that. Run again, the model left the flag off in 5 of 5 tries before the day's AI allowance ran out (the
  two earlier full runs both passed it), so the cause is not confirmed: it may be the model, or the new prompt line.
  A full run on 15 December passed all 89, including this message, but that is one run, so it is not a fix. Do not give the Worker an `LLM_API_KEY` for this: that would switch the app off its
  built-in model.
- The free AI allowance is shared. Cloudflare's free plan gives the whole account 10,000 "neurons" a day, for the
  live app and these runs together. On 14 December, after several full runs and repeats, it ran out partway through a
  run: the log said HTTP 429 ("you have used up your daily free allocation"), and the messages after that read "model
  call failed: unavailable". Cloudflare's documentation says the limits reset daily at 00:00 UTC (05:30 India time),
  but that did not match what happened: the app and the runs stayed refused on 14 December and into the early hours
  of 15 December, while the usage page showed 0 used that day. It answered again by 15 December, 14:16 India time (a
  one-message run, then a full run of 89 of 89), so the time it comes back is not confirmed. If you need the AI at a set
  time, test it first with a one-message run (**only** = `hi-aaj-shaam`, **repeat** = 1). While it is out the app does
  not break: teachers get the form and students get buttons (Failure handling, below). Keep repeats small, and do not
  run the set just before a demo.
- A message that sometimes misses is measured, not judged on one run: Actions → Language check → Run workflow,
  with **only** = part of a message's id (several, separated by commas) and **repeat** = 10, or
  `npm run eval -- --only no-homework --repeat 10`. It prints how many times each message passed, and what the model
  said on each miss. A run of chosen messages never fails on its score.
- In the running app (with `DEMO_MODE` on), coordinator → Health → **Check language understanding**
  runs the same 89 messages against whatever model is live, including Cloudflare's built-in one, five at a time.
  If the AI does not answer a whole group of five, most often because the free daily allowance is used up, the check
  stops there and says so, instead of going on to fail all 89 and log every one.
  On `gpt-oss-120b` (11 December 2026, when the set had 38 messages) it scored 26 of the first 30, then 28 and 30
  after the misses were fixed, and 38 of 38 on the last run that evening. Model output varies, so a later run can
  differ.
- As the product grows: add every real misread (with consent, names removed) to the golden set, and
  run it on every prompt or model change.

## Failure handling

| What goes wrong | What happens |
|---|---|
| Model down, slow or returns junk | Teacher is told nothing was sent and offered the form; student gets buttons and the message is kept; wording falls back to fixed text. Logged as `model_failure` |
| Telegram retries an update | `update_id` is claimed once |
| Double tap | Publishing, linking and status changes only work once |
| Same photo or file twice | Stored once; the student is told |
| Student says "done", then asks something or writes "ok" | Not filed as the work. One tap still hands it in if that was the answer |
| Student adds detail after "I'm stuck", or asks again | The teacher gets the new words; a double tap is one alert |
| Student asks for a task again | The five due soonest are sent again, with how many more are in the app |
| Telegram API fails while sending | Retried with backoff, up to 5 attempts |
| Student blocked the bot | Marked unreachable and shown on the teacher's list |
| Worker restarts or is redeployed | State is in D1; cron resumes; half-sent rows are released after 5 minutes |
| File no longer available | The app says to ask the student to send it again |
| Unknown command or old button | Help text; nothing changes |
| Wrong class or school | Refused, and logged |

## Run it

Requires Node 22.13 or newer. The tests use `node:sqlite`, which needs no flag from 22.13. The current LTS
from nodejs.org is fine.

```bash
npm install
npm test            # unit and scenario tests (and a scan of public/app.js for screens that would print "null")
npm run e2e         # the interview scenario on the real Workers runtime, no accounts needed
npm run typecheck
```

With a real bot on your machine:

```bash
cp .env.example .dev.vars     # fill in the token and setup secret (and a model key, see below)
# in a second terminal, start any https tunnel to port 8787, for example:
#   cloudflared tunnel --url http://localhost:8787
# put the tunnel's address in .dev.vars as PUBLIC_URL, then:
npm run dev
# open <tunnel address>/setup
# locally the job has no timer; run it with: curl "http://localhost:8787/__scheduled"
```

`npm run dev` leaves the `AI` binding unconnected, so it needs no Cloudflare login. To use the AI
locally, put an `LLM_API_KEY` in `.dev.vars`, or run `npx wrangler login` and then
`npx wrangler dev --test-scheduled`.

To put it online see [docs/DEPLOY.md](docs/DEPLOY.md).

## Runbook

| Task | How |
|---|---|
| Deploy | Push to `main` (Cloudflare builds it), or `npm run deploy`. First time: [docs/DEPLOY.md](docs/DEPLOY.md) |
| Create tables and demo data | `/setup` → First time |
| Check it is alive | `GET /healthz` shows `lastJobRun` from the last two minutes; `/help` gets an answer |
| Read logs | Cloudflare → the Worker → Logs, or `npx wrangler tail` |
| Roll back | Worker → Deployments → previous version, or `npx wrangler rollback`. Data is not rolled back |
| Restart | Redeploy. Nothing is held in memory |
| Back up | `npx wrangler d1 export classroom-companion --remote --output=backup.sql` |
| Bot does not answer | `/setup` → Reconnect the bot |
| Messages not understood | Look for `model_failure` (daily AI allowance used up, or a wrong key). `/setup` → Reconnect also tests the model. Buttons and the form keep working |
| Nothing arrives at night | Quiet hours: coordinator → People → Settings |
| Rotate the bot token | `/revoke` in BotFather, update the secret, `/setup` → Reconnect |

## Test accounts

`/setup` → "First time" creates a fictional pilot school at the size in the brief and shows a
single-use invite link for each person. Codes are random, so none are written here.

| School | Person | Role |
|---|---|---|
| Greenfield Public School | Meera | Coordinator |
| | Anita Rao | Teacher, 8B Maths |
| | Prakash Menon | Teacher, 8A Maths |
| | Vikram Das | Teacher, 8A Science |
| | Kavita Joshi | Teacher, 8B Science |
| | Farah Khan | Teacher, English, 8A and 8B |
| | Pooja Mishra | Teacher, Hindi, 8A and 8B |
| | 31 students, including Aarav Sharma and Diya Reddy | Students, 8B |
| | 31 students, including Kabir Nair | Students, 8A |
| Riverside High School | Joseph Thomas | Teacher, 8A Maths |
| | Neha Verma | Student, 8A |

Student links are folded under each class on the setup page. The brief gives Grade 8, sections 8A
and 8B, 62 students and six subject teachers, and names only Meera. Every other name, the even
split and who teaches which section are assumptions ([src/admin/pilot.ts](src/admin/pilot.ts)).
The second school exists to show that nothing crosses schools.

## Representative test cases

Automated versions are in `test/`; these can be repeated by hand.

1. **Assign with a relative date, then change it.** As Anita: `8B maths: do exercise 4.2 q1 to q8,
   bring it day after. Those who did the extra sheet can skip q8.` Expect a draft due two days
   later at 8:00 pm. Send it. Then `maths homework is due Friday now` → Apply. The student sees the
   old and new date.
2. **Stuck and silent are treated differently.** Aarav replies `stuck on question 5`; Anita gets an
   alert. Diya says nothing. Anita sends `/remind` → +5 hours. Aarav gets a check-in and Anita a
   "still stuck" alert; Diya gets a gentle "did you see this?" nudge. (Do this in school hours, or
   turn quiet hours off first.)
3. **Wrong class and reused code.** Anita sends `8A: do exercise 1 tomorrow` → refused. Another
   account sends Aarav's used code → "That code didn't work".
4. **Every number opens its people.** As Anita, tap *To review* on Today: the students with work waiting. Open
   **Students**, tap Aarav's tile: his tasks, what he handed in, the feedback, and *Everything they did*. As Meera,
   open **Teachers**, tap Anita, tap *Talk to*: the same list Anita sees; tap a section, then a student. Then open
   **Students**: everyone A to Z; pick a section or a subject, tap *To review*, then a student: each subject with its
   teacher and how far along they are.
5. **A teacher is away, a cover has a last day.** Meera makes Anita inactive (optionally with a day she is expected
   back), then asks Prakash to cover Maths 8B until a chosen day. Nothing moves until he accepts; the students are
   told the day; after that day the cover ends and Meera is told.

## Logs

One JSON line per event (Cloudflare → the Worker → Logs, or `npx wrangler tail`). Most of them also
feed the Activity tab. Names and message text stay in the database and are not printed.
[Sample lines](docs/SAMPLE_LOGS.md) for the five events the brief asks for.

`assignment_created`, `assignment_published`, `assignment_updated`, `assignment_cancelled`,
`reminder_run`, `reminder_sent`, `submission_received`, `feedback_sent`, `feedback_delivered`,
`model_failure`, `send_failed`, `access_denied`, `duplicate_ignored`, `triage_viewed`

```json
{"event":"reminder_sent","at":"…","schoolId":1,"assignmentId":3,"studentId":2,"detail":"silent_nudge"}
```

`GET /healthz` returns the last time the background job ran.

## Known limitations

- "Seen" means the student tapped, replied or opened the app. Telegram gives bots no read receipts.
- A direct reply that fails to send is not retried (the action is still saved).
- Typing names into a task needs a full or unique first name. Ticking them on the draft does not.
- A section of more than 80 students is narrowed in the app, not on the draft card.
- The Talk to list looks at current work only. It does not score a student's history of missed
  deadlines.
- Files from the app are limited to 10 MB and the types listed under *Attachments*. Files sent in chat are not
  checked by this app, only by Telegram. A file is shown by name; there is no in-app PDF viewer, it is saved from
  the app and opened on the phone.
- Only a teacher who takes the same subject in both sections can give both at once. Everyone else asks twice, once per section.
- A change applies to everyone who has the task, not to named students (the card says so).
- A teacher with two subjects in one class gets the first subject on tasks made with the form.
- Demo time jumps record reminders at the pretend time. Jump forwards in order, or reset.
- Free tiers: 20 queued messages go per run and the rest follow a minute at a time. A busy day can
  use up the free AI allowance or hit a rate limit, which falls back to buttons.
- One reminder pass reads at most 1,000 open items, those still worth reminding first. A larger
  deployment needs paging per school or a queue.
- Morning briefings go out one a minute between 7 and 10 am, so about 180 teachers fit across all schools.
- No schema migrations: tables are created if missing, never altered. (The `attachments`, `cover_requests` and
  `assignment_topics` tables are created the first time they are used, so adding them needed no setup step.)
- The golden set is small and written for this project, not collected from the school. Fixes were
  tuned against it, so its score overstates how well new messages will be read.
- The setup page is protected only by a long secret, with no rate limit.
- A Telegram update is marked as seen before it is handled, so if the Worker dies part-way it is not
  replayed; the person sends it again.
- A photo or file with no caption is taken as the finished work when only one task is open.
- No automatic retention rule. The coordinator can delete a student for good, but nothing is deleted
  on a schedule. For real students (13 to 14) that needs parental consent and a decision on what
  the model provider may receive.
- A name is corrected going forward. A message already waiting to go, and an old line in a student's history, keeps the
  old spelling. The change itself is recorded as "old → new": in the student's history, and for a teacher in the audit
  trail (the `events` table), which no screen lists. The server log says a rename happened but not whose name. A
  coordinator corrects her own name herself (People → Settings); a question already sent to a teacher keeps the old one.
- A subject with no teacher holds its alerts until a teacher the coordinator asked accepts, or a teacher
  joins. It never picks a covering teacher by itself, and it never gives one a section they have not accepted.
- A request to cover is chased (24 hours, 48 hours) but never times out: Meera takes it back or asks someone
  else. A teacher who is not using the app or the bot sees nothing.
- A cover has a last day but no first day: it begins when the teacher says yes. Starting it on a later date would
  mean making the other teacher inactive on that date by the clock, which is deliberately not done. "Expected back" is
  a reminder to Meera; it never makes anyone active.
- The coordinator can read any student's work and files in her school. That is a decision for the school and the
  parents (see below), and every student record she opens is in the log. Inactive and invited teachers have a tile
  but nothing to open.
- The home **Not joined yet** tile counts every enrolled student who has not joined; the morning briefing counts the
  ones with something waiting, as before. Only the teacher's words (not files) stay in a student's app for 7 days.
- The "same task" check compares titles and subjects only, by rules; it never reads what a student wrote or what a
  task asks. It will miss a task whose title looks nothing like work already done, and leaves out a task whose title
  merely looks like it (the teacher is told which, and sets it again if it should be repeated).
- A task is carried to a moved student only if it is for the whole section and fell due in the last 30 days. Tasks
  set for named students, cancelled tasks and older ones are not, and the 40 most recent are the most that is given.
- A student who moved in before this change has no "moved in" record and gets none of the above retroactively.
- A task's chapter or topic is compared as words, so "Fractions" and "Fractions and decimals" are left to the titles; it
  never reads what a task asks.
- Testing used one real Telegram account that switched roles with `/switch`, plus many fake accounts in
  the automated tests. A pilot needs each person on their own phone, and that has not been tried.
- The Mini App's file picker and file links were tried in desktop Chrome and Telegram Web, not in a phone's
  in-app browser. On a phone, check **Attach files** and opening a file once.
- The **Rename** buttons (People, a student's record, the teacher cards, the invites waiting for a teacher, and
  People → Settings → Your name) were tried only in the simulated page, not on a phone. The server side has its own tests.
- The Mini App is tested in a simulated page, not a real browser. `test/app-ui.test.ts` runs `public/app.js` in
  happy-dom against the real Worker and database, signs in as each teacher, the coordinator and students, taps every
  tile, chip, filter and tab it can, and checks that each number on a button is the number of people or tasks on the
  screen it opens. `test/app-dom.test.ts` also scans the code for one known mistake (a null handed to the DOM prints
  the word "null"). What a simulated page cannot say: how it looks (layout, colours, tap sizes) and how it behaves
  in Telegram's phone browser. The screens were looked at in desktop Chrome, and at a phone's width in a narrow
  window, through the live bot; nobody has used them on a phone yet.

**Production next:** a queue for sending, migrations, per-school settings and onboarding import,
names replaced before model calls, alerting on `model_failure` and `send_failed`, retention rules.

## How AI was used, and where I overrode it

The code was written with an AI coding agent (Claude) from the assignment and from what I asked for in chat.
I tried what it built in the live bot and decided what stayed. These are the places where my decision changed what
it first built or proposed; the commit that made each change is beside it.

- **Which model.** I asked for Gemini. The agent found that its terms rule out apps that under-18s are likely to
  use, and the students here are 13 and 14. So the app uses Cloudflare's built-in models by default: no key, and no
  second provider. `db0b08f`
- **What the coordinator can see.** The first build gave her counts only. I asked for read access to students' work
  in her school. It is read-only, every record she opens is logged (`record_viewed`), and the README names it as a
  decision for the school and parents. `ed413b7`
- **Covers.** At first a cover took effect when the coordinator approved it. Now the covering teacher has to accept,
  and the system never picks one itself. `69e377b`
- **Invites.** Teachers could add students and send invite links. Now only the coordinator can, it is checked on the
  server, and a teacher's attempt is refused and logged. `3c966ed`
- **Both sections.** Only a teacher of the same subject in two sections gets a *Both* button, and it still makes one
  task per section, so replies and reminders never mix. `ccec048` `4ba3ac9`
- **Screens.** I questioned two pickers that were always on screen and that only the one-phone demo needed. Both
  went. `2e0ed28`
- **Numbers.** A tile said "1 on track" over an empty list. Now one function decides each student's verdict and every
  count comes from the list it opens, with a test for each teacher and section. `a85b96a`
- **Testing, said plainly.** I asked for a real-phone check before pushing, and for anything tried only in a
  simulated page to go in its own commit. The README says how each thing was tested: the Mini App has been clicked
  through in a simulated page and looked at in desktop Chrome, not used on a phone. `2d10c1d` `e0d4236`
- **Taken as suggested:** keeping a teacher's written feedback visible in the app for 7 days. `ed413b7`

The same split runs through the product: the language model describes and words; code decides recipients, dates,
permissions and state ([where the model decides](#where-the-model-decides-and-where-code-does)). Each change is
checked with `npm run typecheck && npm test`; `npm run e2e` plays the interview scenario on the real Worker runtime;
`npm run eval` scores the real model (see [Testing the language understanding](#testing-the-language-understanding)).
The [walkthrough](docs/WALKTHROUGH.md) maps each flow, the data and the failure cases to their code.

Stack: TypeScript on Cloudflare Workers and D1; libraries Hono and zod; wrangler and vitest for tooling. No starter
template.
