# Deploy

About 10 minutes. You need a Telegram account, a GitHub account and a Cloudflare account (free). No
AI key is needed. Never put the token or the setup secret in the repository.

## 1. Create the bot
In Telegram open **@BotFather** → `/newbot` → give it a name and a username ending in `bot`.
Keep the token it gives you.

## 2. Deploy the Worker
Cloudflare dashboard → **Workers & Pages** → **Create application** → **Import a repository** →
choose your GitHub account and this repository → keep the name `classroom-companion` (it must match
`wrangler.jsonc`) → **Save and Deploy**. The database is created on the first deploy, and every push
to the main branch deploys again.

From your own machine instead: `npm install`, `npx wrangler login`, `npm run deploy`.

## 3. Add the two secrets
Worker → **Settings** → **Variables and Secrets** → add each as type **Secret**, then deploy:

| Name | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | from BotFather |
| `SETUP_SECRET` | a long random passphrase you make up |

Optional: add `LLM_API_KEY` to use another model provider instead of Cloudflare's built-in models
(see `.env.example`).

## 4. Connect the bot and create the demo school
Open `https://classroom-companion.<your-subdomain>.workers.dev/setup`, enter the setup secret, choose
**First time: connect bot, add demo school**, and run. It creates the tables, points Telegram at the
Worker, installs the command menu, sends one test message through the model and shows the invite links: one per person, two for
a teacher with two classes, students folded under their class. Open the links for the people you want
to play, each from the Telegram account that should be that person.

## 5. Turn on the Mini App link
BotFather → `/mybots` → your bot → **Bot Settings** → **Configure Mini App** → **Enable Mini App** →
send the Worker address. `https://t.me/<your_bot>?startapp` then opens the app.

## 6. Check
- `https://…/healthz` shows `lastJobRun` within the last couple of minutes.
- Send `/help` to the bot.
- Send `/dashboard` to get a link that opens the dashboard in a browser. It works once and stops after 10 minutes.

## Roll back, restart, reset
- **Roll back:** Worker → **Deployments** → pick the previous version → roll back (or
  `npx wrangler rollback`). Data is not rolled back; the schema only ever adds tables.
- **Restart:** there is no process to restart. Redeploy; all state is in the database and the job
  carries on.
- **Back up:** `npx wrangler d1 export classroom-companion --remote --output=backup.sql`
- **Reset demo data:** `/setup` → **Delete ALL data and start again**.
- **Rotate the bot token:** `/revoke` in BotFather, update the secret, then `/setup` →
  **Reconnect the bot**.

## If something is off
| Symptom | Check |
|---|---|
| Bot does not answer | `/setup` → Reconnect the bot |
| `/healthz` says the database is not initialised | Run `/setup` |
| "I couldn't read that just now" | Logs → `model_failure`: daily AI allowance used up, or a wrong key if you set one |
| Setup says "AI check failed" | The text after it names the cause. Buttons and the form still work |
| Nothing arrives in the evening | Quiet hours (coordinator → People → Settings) |
