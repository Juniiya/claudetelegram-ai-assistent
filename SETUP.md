# Quick Setup — Accounts & API Keys Checklist

Everything you need to get the relay running. Work through each section, fill in your `.env`, and you're good to go.

```
cp .env.example .env
bun install
```

---

## 1. Telegram Bot (REQUIRED)

**What you need:** Bot token + your user ID

| Step | Action |
|------|--------|
| 1 | Open Telegram, search for **@BotFather** |
| 2 | Send `/newbot`, pick a name and username (must end in `bot`) |
| 3 | Copy the **bot token** BotFather gives you |
| 4 | Message **@userinfobot** on Telegram to get your **user ID** |

```env
TELEGRAM_BOT_TOKEN=<paste bot token>
TELEGRAM_USER_ID=<paste user ID>
```

**Test:** `bun run test:telegram` — you should receive a test message.

---

## 2. Supabase — Memory & Database (REQUIRED)

**What you need:** Project URL + anon key + access token

| Step | Action |
|------|--------|
| 1 | Go to [supabase.com](https://supabase.com), create a free account |
| 2 | Create a new project (any name, pick a region close to you) |
| 3 | Wait ~2 min for it to provision |
| 4 | Go to **Project Settings > API** |
| 5 | Copy **Project URL** and **anon public key** |

```env
SUPABASE_URL=<paste project URL>
SUPABASE_ANON_KEY=<paste anon key>
```

**Database setup:**
1. Go to **SQL Editor** in Supabase dashboard
2. Paste and run the contents of `db/schema.sql`

**Semantic search (optional but recommended):**
1. Get an OpenAI API key from [platform.openai.com](https://platform.openai.com)
2. Deploy edge functions: see Phase 2 in `CLAUDE.md` for details
3. Store `OPENAI_API_KEY` in Supabase > Project Settings > Edge Functions > Secrets

**MCP connection (for Claude Code to manage your DB):**
1. Go to [supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens)
2. Create an access token
3. Run: `claude mcp add supabase -- npx -y @supabase/mcp-server-supabase@latest --access-token <YOUR_TOKEN>`

---

## 3. Personalization (RECOMMENDED)

```env
USER_NAME=<your first name>
USER_EMAIL=<your email address>
USER_TIMEZONE=<your timezone, e.g. Europe/Amsterdam, America/New_York>
```

Then edit `config/profile.md` with info about yourself (copy from `config/profile.example.md`).

---

## 4. Voice Transcription (OPTIONAL)

Lets the bot understand voice messages on Telegram.

**Option A: Groq (recommended — free, fast)**

| Step | Action |
|------|--------|
| 1 | Go to [console.groq.com](https://console.groq.com), create a free account |
| 2 | Go to **API Keys**, create a new key |

```env
VOICE_PROVIDER=groq
GROQ_API_KEY=<paste key>
```

**Option B: Local Whisper (offline, private)**
- Requires `ffmpeg` and `whisper-cpp` installed
- See Phase 7 in `CLAUDE.md` for details

**Test:** `bun run test:voice`

---

## 5. Google Integration — Gmail + Calendar (OPTIONAL)

Lets the bot read/send emails and manage your calendar.

| Step | Action |
|------|--------|
| 1 | Go to [console.cloud.google.com](https://console.cloud.google.com) |
| 2 | Create a new project (or use existing) |
| 3 | Enable **Gmail API** and **Google Calendar API** |
| 4 | Go to **APIs & Services > Credentials** |
| 5 | Click **Create Credentials > OAuth client ID** |
| 6 | Application type: **Web application** |
| 7 | Add authorized redirect URI: `http://localhost:8085` |
| 8 | Copy **Client ID** and **Client Secret** |
| 9 | Go to **OAuth consent screen**, add your email as a **test user** |

```env
GOOGLE_CLIENT_ID=<paste client ID>
GOOGLE_CLIENT_SECRET=<paste client secret>
```

**Get refresh token:**
```bash
bun run scripts/google-auth.ts
```
Opens a browser, you log in, token is saved automatically.

```env
GOOGLE_REFRESH_TOKEN=<auto-filled by the script>
```

---

## 6. Phone Calls — Twilio (OPTIONAL)

Lets the bot call your phone for two-way voice conversations.

| Step | Action |
|------|--------|
| 1 | Go to [twilio.com](https://www.twilio.com), create an account |
| 2 | Buy a phone number (~$1.15/month) |
| 3 | Copy **Account SID** and **Auth Token** from the console dashboard |

```env
TWILIO_ACCOUNT_SID=<paste SID, starts with AC>
TWILIO_AUTH_TOKEN=<paste auth token>
TWILIO_PHONE_NUMBER=<your Twilio number, e.g. +1234567890>
USER_PHONE_NUMBER=<your personal phone number, e.g. +1234567890>
```

---

## 7. ElevenLabs — Conversational AI Voice (OPTIONAL)

Upgrades phone calls from one-way TTS to two-way natural voice conversations.

**Requires:** Twilio set up first (step 6).

| Step | Action |
|------|--------|
| 1 | Go to [elevenlabs.io](https://elevenlabs.io), create an account |
| 2 | Go to **Profile > API Key**, create a key (enable Text to Speech + Conversational AI) |
| 3 | Go to **Conversational AI**, create a new agent |
| 4 | Set language to your preference |
| 5 | Set **Agent output audio format** to `ulaw 8000` |
| 6 | Set **User input audio format** to `ulaw 8000` |
| 7 | Copy the **Agent ID** |
| 8 | Connect Twilio: in agent settings > Phone Numbers > Add Twilio, enter your Twilio SID, auth token, and phone number |

```env
ELEVENLABS_API_KEY=<paste API key>
ELEVENLABS_AGENT_ID=<paste agent ID>
```

**Also required:** [ngrok](https://ngrok.com) for tunneling (free account).

```bash
# Install ngrok
curl -sSL -o /tmp/ngrok.zip https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.zip
unzip /tmp/ngrok.zip -d ~/.local/bin

# Auth
ngrok config add-authtoken <your_ngrok_token>
```

---

## 8. Start the Bot

```bash
# Test run
bun run start

# Send a message to your bot on Telegram — it should respond!

# Run in background (Linux)
# See Phase 5 in CLAUDE.md for systemd/PM2 setup
```

---

## Summary — All Accounts Needed

| Service | Required? | Free? | What for |
|---------|-----------|-------|----------|
| **Telegram** | Yes | Yes | Bot interface |
| **Supabase** | Yes | Yes | Memory & database |
| **Claude Code** | Yes | Subscription | AI brain |
| **Groq** | Optional | Yes | Voice message transcription |
| **Google Cloud** | Optional | Yes | Gmail + Calendar |
| **Twilio** | Optional | ~$1.15/mo | Phone calls |
| **ElevenLabs** | Optional | Free tier / $5+/mo | Natural voice calls |
| **ngrok** | Optional* | Yes | Tunnel for phone calls |

*Required if using ElevenLabs phone calls.
