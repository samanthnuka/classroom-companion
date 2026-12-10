# Deploy

About 15 minutes. You need a Telegram account, a GitHub account, a Cloudflare account (free) and a
model key (Groq's free tier by default). Never put any of the keys in the repository.

## 1. Create the bot
In Telegram open **@BotFather** → `/newbot` → give it a name and a username ending in `bot`.
Keep the token it gives you.

## 2. Get a model key
At <https://console.groq.com/keys> create an API key. (Any OpenAI-compatible API or Anthropic also
works: see `.env.example`.)

## 3. Deploy the Worker
Cloudflare dashboard → **Workers & Pages** → **Create application** → **Import a repository** →
choose your GitHub account and this repository → keep the name `classroom-companion` (it must match
`wrangler.jsonc`) → **Save and Deploy**. The database is created on the first deploy, and every push
to the main branch deploys again.

From your own machine instead: `npm install`, `npx wrangler login`, `npm run deploy`.

## 4. Add the three secrets
Worker → **Settings** → **Variables and Secrets** → add each as type **Secret**, then deploy:

| Name | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | from BotFather |
| `SETUP_SECRET` | a long random passphrase you make up |
| `LLM_API_KEY` | the model key |

## 5. Connect the bot and create the demo school
Open `https://classroom-companion.<your-subdomain>.workers.dev/setup`, enter the setup secret, choose
**First time: connect bot, add demo school**, and run. It creates the tables, points Telegram at the
Worker and shows one invite link per person. Open each link from the Telegram account that should be
that person.

## 6. Turn on the Mini App link
BotFather → `/mybots` → your bot → **Bot Settings** → **Configure Mini App** → **Enable Mini App** →
send the Worker address. `https://t.me/<your_bot>?startapp` then opens the app.

## 7. Check
- `https://…/healthz` shows `lastJobRun` within the last couple of minutes.
- Send `/help` to the bot.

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
| "I couldn't read that just now" | Logs → `model_failure`: wrong key or rate limit |
| Nothing arrives in the evening | Quiet hours (coordinator → Invites & settings) |
