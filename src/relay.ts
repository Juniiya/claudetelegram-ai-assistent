/**
 * Claude Code Telegram Relay
 *
 * Minimal relay that connects Telegram to Claude Code CLI.
 * Customize this for your own needs.
 *
 * Run: bun run src/relay.ts
 */

import { Bot, Context } from "grammy";
import { spawn } from "bun";
import { writeFile, mkdir, readFile, unlink } from "fs/promises";
import { join, dirname } from "path";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { transcribe } from "./transcribe.ts";
import {
  processMemoryIntents,
  getMemoryContext,
  getRelevantContext,
  getRecentMessages,
} from "./memory.ts";
import {
  listCalendarEvents,
  createCalendarEvent,
  deleteCalendarEvent,
  listEmails,
  readEmail,
  sendEmail,
} from "./google.ts";
import { makeCall, isPhoneConfigured, startPhoneServer, type PhoneServerDeps } from "./phone.ts";

const PROJECT_ROOT = dirname(dirname(import.meta.path));

// ============================================================
// CONFIGURATION
// ============================================================

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const ALLOWED_USER_ID = process.env.TELEGRAM_USER_ID || "";
const CLAUDE_PATH = process.env.CLAUDE_PATH || "claude";
const PROJECT_DIR = process.env.PROJECT_DIR || "";
const RELAY_DIR = process.env.RELAY_DIR || join(process.env.HOME || "~", ".claude-relay");

// Directories
const TEMP_DIR = join(RELAY_DIR, "temp");
const UPLOADS_DIR = join(RELAY_DIR, "uploads");

// Session tracking for conversation continuity
const SESSION_FILE = join(RELAY_DIR, "session.json");

interface SessionState {
  lastActivity: string;
  lastProcessedUpdateId?: number;
}

// ============================================================
// SESSION MANAGEMENT
// ============================================================

async function loadSession(): Promise<SessionState> {
  try {
    const content = await readFile(SESSION_FILE, "utf-8");
    return JSON.parse(content);
  } catch {
    return { lastActivity: new Date().toISOString() };
  }
}

async function saveSession(state: SessionState): Promise<void> {
  await writeFile(SESSION_FILE, JSON.stringify(state, null, 2));
}

let session = await loadSession();

// ============================================================
// LOCK FILE (prevent multiple instances)
// ============================================================

const LOCK_FILE = join(RELAY_DIR, "bot.lock");

async function acquireLock(): Promise<boolean> {
  try {
    const existingLock = await readFile(LOCK_FILE, "utf-8").catch(() => null);

    if (existingLock) {
      const pid = parseInt(existingLock);
      try {
        process.kill(pid, 0); // Check if process exists
        console.log(`Another instance running (PID: ${pid})`);
        return false;
      } catch {
        console.log("Stale lock found, taking over...");
      }
    }

    await writeFile(LOCK_FILE, process.pid.toString());
    return true;
  } catch (error) {
    console.error("Lock error:", error);
    return false;
  }
}

async function releaseLock(): Promise<void> {
  await unlink(LOCK_FILE).catch(() => {});
}

// Cleanup on exit
process.on("exit", () => {
  try {
    require("fs").unlinkSync(LOCK_FILE);
  } catch {}
});
process.on("SIGINT", async () => {
  await releaseLock();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await releaseLock();
  process.exit(0);
});

// ============================================================
// SETUP
// ============================================================

if (!BOT_TOKEN) {
  console.error("TELEGRAM_BOT_TOKEN not set!");
  console.log("\nTo set up:");
  console.log("1. Message @BotFather on Telegram");
  console.log("2. Create a new bot with /newbot");
  console.log("3. Copy the token to .env");
  process.exit(1);
}

// Create directories
await mkdir(TEMP_DIR, { recursive: true });
await mkdir(UPLOADS_DIR, { recursive: true });

// ============================================================
// SUPABASE (optional — only if configured)
// ============================================================

const supabase: SupabaseClient | null =
  process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY)
    : null;

async function saveMessage(
  role: string,
  content: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.from("messages").insert({
      role,
      content,
      channel: "telegram",
      metadata: metadata || {},
    });
  } catch (error) {
    console.error("Supabase save error:", error);
  }
}

// Acquire lock
if (!(await acquireLock())) {
  console.error("Could not acquire lock. Another instance may be running.");
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

// ============================================================
// SECURITY: Only respond to authorized user
// ============================================================

bot.use(async (ctx, next) => {
  const userId = ctx.from?.id.toString();

  // If ALLOWED_USER_ID is set, enforce it
  if (ALLOWED_USER_ID && userId !== ALLOWED_USER_ID) {
    console.log(`Unauthorized: ${userId}`);
    await ctx.reply("This bot is private.");
    return;
  }

  await next();
});

// ============================================================
// CORE: Call Claude CLI
// ============================================================

async function callClaude(
  prompt: string,
  options?: { continue?: boolean; imagePath?: string }
): Promise<string> {
  const args = [CLAUDE_PATH, "-p", prompt, "--dangerously-skip-permissions"];

  // Continue the most recent conversation for context continuity
  if (options?.continue) {
    args.push("--continue");
  }

  args.push("--output-format", "text");

  console.log(`Calling Claude: ${prompt.substring(0, 50)}...`);

  try {
    const proc = spawn(args, {
      stdout: "pipe",
      stderr: "pipe",
      cwd: PROJECT_DIR || undefined,
      env: {
        ...process.env,
      },
    });

    const output = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();

    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      console.error("Claude exit code:", exitCode);
      console.error("Claude stderr:", stderr || "(empty)");
      console.error("Claude stdout:", output.substring(0, 200) || "(empty)");

      // If --continue failed (no prior session), retry without it
      if (options?.continue && (stderr.includes("no conversation") || stderr.includes("session") || exitCode !== 0)) {
        console.log("Retrying without --continue...");
        const retryArgs = args.filter(a => a !== "--continue");
        const retryProc = spawn(retryArgs, {
          stdout: "pipe",
          stderr: "pipe",
          cwd: PROJECT_DIR || undefined,
          env: { ...process.env },
        });
        const retryOutput = await new Response(retryProc.stdout).text();
        const retryStderr = await new Response(retryProc.stderr).text();
        const retryExit = await retryProc.exited;

        if (retryExit !== 0) {
          console.error("Retry also failed:", retryStderr || retryOutput);
          return `Error: ${retryStderr || retryOutput || "Claude exited with code " + retryExit}`;
        }

        session.lastActivity = new Date().toISOString();
        await saveSession(session);
        return retryOutput.trim();
      }

      return `Error: ${stderr || output || "Claude exited with code " + exitCode}`;
    }

    // Update activity timestamp
    session.lastActivity = new Date().toISOString();
    await saveSession(session);

    return output.trim();
  } catch (error) {
    console.error("Spawn error:", error);
    return `Error: Could not run Claude CLI`;
  }
}

// ============================================================
// MESSAGE HANDLERS
// ============================================================

// Dedup guard — skip messages already processed (prevents crash-loop reprocessing)
function isAlreadyProcessed(ctx: Context): boolean {
  const updateId = ctx.update.update_id;
  if (session.lastProcessedUpdateId && updateId <= session.lastProcessedUpdateId) {
    console.log(`Skipping already-processed update ${updateId}`);
    return true;
  }
  return false;
}

async function markProcessed(ctx: Context): Promise<void> {
  session.lastProcessedUpdateId = ctx.update.update_id;
  await saveSession(session);
}

// Text messages
bot.on("message:text", async (ctx) => {
  if (isAlreadyProcessed(ctx)) return;

  const text = ctx.message.text;
  console.log(`Message: ${text.substring(0, 50)}...`);

  await ctx.replyWithChatAction("typing");

  await saveMessage("user", text);

  // Gather context: recent messages + semantic search + facts/goals + google
  const [relevantContext, memoryContext, recentMessages, googleContext] = await Promise.all([
    getRelevantContext(supabase, text),
    getMemoryContext(supabase),
    getRecentMessages(supabase, 10),
    getGoogleContext(),
  ]);

  const enrichedPrompt = buildPrompt(text, relevantContext, memoryContext, recentMessages, googleContext);
  const rawResponse = await callClaude(enrichedPrompt, { continue: true });

  // Parse and save any memory intents, then process Google actions
  const afterMemory = await processMemoryIntents(supabase, rawResponse);
  const response = await processGoogleActions(afterMemory);

  await saveMessage("assistant", response);
  await sendResponse(ctx, response);
  await markProcessed(ctx);
});

// Voice messages
bot.on("message:voice", async (ctx) => {
  if (isAlreadyProcessed(ctx)) return;

  const voice = ctx.message.voice;
  console.log(`Voice message: ${voice.duration}s`);
  await ctx.replyWithChatAction("typing");

  if (!process.env.VOICE_PROVIDER) {
    await ctx.reply(
      "Voice transcription is not set up yet. " +
        "Run the setup again and choose a voice provider (Groq or local Whisper)."
    );
    return;
  }

  try {
    const file = await ctx.getFile();
    const url = `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`;
    const response = await fetch(url);
    const buffer = Buffer.from(await response.arrayBuffer());

    const transcription = await transcribe(buffer);
    if (!transcription) {
      await ctx.reply("Could not transcribe voice message.");
      return;
    }

    await saveMessage("user", `[Voice ${voice.duration}s]: ${transcription}`);

    const [relevantContext, memoryContext, recentMessages, googleContext] = await Promise.all([
      getRelevantContext(supabase, transcription),
      getMemoryContext(supabase),
      getRecentMessages(supabase, 10),
      getGoogleContext(),
    ]);

    const enrichedPrompt = buildPrompt(
      `[Voice message transcribed]: ${transcription}`,
      relevantContext,
      memoryContext,
      recentMessages,
      googleContext
    );
    const rawResponse = await callClaude(enrichedPrompt, { continue: true });
    const afterMemory = await processMemoryIntents(supabase, rawResponse);
    const claudeResponse = await processGoogleActions(afterMemory);

    await saveMessage("assistant", claudeResponse);
    await sendResponse(ctx, claudeResponse);
    await markProcessed(ctx);
  } catch (error) {
    console.error("Voice error:", error);
    await ctx.reply("Could not process voice message. Check logs for details.");
  }
});

// Photos/Images
bot.on("message:photo", async (ctx) => {
  if (isAlreadyProcessed(ctx)) return;

  console.log("Image received");
  await ctx.replyWithChatAction("typing");

  try {
    // Get highest resolution photo
    const photos = ctx.message.photo;
    const photo = photos[photos.length - 1];
    const file = await ctx.api.getFile(photo.file_id);

    // Download the image
    const timestamp = Date.now();
    const filePath = join(UPLOADS_DIR, `image_${timestamp}.jpg`);

    const response = await fetch(
      `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`
    );
    const buffer = await response.arrayBuffer();
    await writeFile(filePath, Buffer.from(buffer));

    // Claude Code can see images via file path
    const caption = ctx.message.caption || "Analyze this image.";
    const prompt = `[Image: ${filePath}]\n\n${caption}`;

    await saveMessage("user", `[Image]: ${caption}`);

    const claudeResponse = await callClaude(prompt, { continue: true });

    // Cleanup after processing
    await unlink(filePath).catch(() => {});

    const cleanResponse = await processMemoryIntents(supabase, claudeResponse);
    await saveMessage("assistant", cleanResponse);
    await sendResponse(ctx, cleanResponse);
    await markProcessed(ctx);
  } catch (error) {
    console.error("Image error:", error);
    await ctx.reply("Could not process image.");
  }
});

// Documents
bot.on("message:document", async (ctx) => {
  if (isAlreadyProcessed(ctx)) return;

  const doc = ctx.message.document;
  console.log(`Document: ${doc.file_name}`);
  await ctx.replyWithChatAction("typing");

  try {
    const file = await ctx.getFile();
    const timestamp = Date.now();
    const fileName = doc.file_name || `file_${timestamp}`;
    const filePath = join(UPLOADS_DIR, `${timestamp}_${fileName}`);

    const response = await fetch(
      `https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`
    );
    const buffer = await response.arrayBuffer();
    await writeFile(filePath, Buffer.from(buffer));

    const caption = ctx.message.caption || `Analyze: ${doc.file_name}`;
    const prompt = `[File: ${filePath}]\n\n${caption}`;

    await saveMessage("user", `[Document: ${doc.file_name}]: ${caption}`);

    const claudeResponse = await callClaude(prompt, { continue: true });

    await unlink(filePath).catch(() => {});

    const cleanResponse = await processMemoryIntents(supabase, claudeResponse);
    await saveMessage("assistant", cleanResponse);
    await sendResponse(ctx, cleanResponse);
    await markProcessed(ctx);
  } catch (error) {
    console.error("Document error:", error);
    await ctx.reply("Could not process document.");
  }
});

// ============================================================
// HELPERS
// ============================================================

// ============================================================
// GOOGLE CONTEXT & ACTIONS
// ============================================================

async function getGoogleContext(): Promise<string> {
  const parts: string[] = [];

  // Calendar: today's events
  try {
    const now = new Date();
    const endOfDay = new Date(now);
    endOfDay.setHours(23, 59, 59, 999);

    const events = await listCalendarEvents(now.toISOString(), endOfDay.toISOString(), 10);
    if (events.length > 0) {
      parts.push("TODAY'S CALENDAR:");
      for (const e of events) {
        const start = e.start?.dateTime
          ? new Date(e.start.dateTime).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone: USER_TIMEZONE })
          : "All day";
        const loc = e.location ? ` @ ${e.location}` : "";
        parts.push(`- ${start}: ${e.summary}${loc}`);
      }
    } else {
      parts.push("TODAY'S CALENDAR: No events today.");
    }
  } catch (err) {
    console.error("Calendar fetch error:", err);
  }

  // Gmail: recent unread
  try {
    const emails = await listEmails("is:unread", 5);
    if (emails.length > 0) {
      parts.push("\nUNREAD EMAILS (" + emails.length + "):");
      for (const e of emails) {
        parts.push(`- [${e.id}] From: ${e.from} | Subject: ${e.subject}`);
      }
    }
  } catch (err) {
    console.error("Gmail fetch error:", err);
  }

  return parts.length > 0 ? parts.join("\n") : "";
}

async function processGoogleActions(response: string): Promise<string> {
  let processed = response;

  // Process [CREATE_EVENT: JSON] tags
  const eventRegex = /\[CREATE_EVENT:\s*(\{[\s\S]*?\})\s*\]/g;
  let match;
  while ((match = eventRegex.exec(processed)) !== null) {
    try {
      const opts = JSON.parse(match[1]);
      const event = await createCalendarEvent(opts);
      console.log("Created calendar event:", event.summary);
      processed = processed.replace(match[0], `✅ Event created: ${event.summary}`);
    } catch (err: any) {
      console.error("Create event error:", err);
      processed = processed.replace(match[0], `❌ Failed to create event: ${err.message}`);
    }
  }

  // Process [DELETE_EVENT: eventId] tags
  const deleteRegex = /\[DELETE_EVENT:\s*(.+?)\s*\]/g;
  while ((match = deleteRegex.exec(processed)) !== null) {
    try {
      await deleteCalendarEvent(match[1]);
      console.log("Deleted calendar event:", match[1]);
      processed = processed.replace(match[0], "✅ Event deleted.");
    } catch (err: any) {
      processed = processed.replace(match[0], `❌ Failed to delete event: ${err.message}`);
    }
  }

  // Process [SEND_EMAIL: JSON] tags
  const emailRegex = /\[SEND_EMAIL:\s*(\{[\s\S]*?\})\s*\]/g;
  while ((match = emailRegex.exec(processed)) !== null) {
    try {
      const opts = JSON.parse(match[1]);
      await sendEmail(opts);
      console.log("Sent email to:", opts.to);
      processed = processed.replace(match[0], `✅ Email sent to ${opts.to}`);
    } catch (err: any) {
      processed = processed.replace(match[0], `❌ Failed to send email: ${err.message}`);
    }
  }

  // Process [READ_EMAIL: messageId] tags
  const readRegex = /\[READ_EMAIL:\s*(.+?)\s*\]/g;
  while ((match = readRegex.exec(processed)) !== null) {
    try {
      const email = await readEmail(match[1]);
      const summary = `📧 **${email.subject}**\nFrom: ${email.from}\nDate: ${email.date}\n\n${email.body.substring(0, 500)}`;
      processed = processed.replace(match[0], summary);
    } catch (err: any) {
      processed = processed.replace(match[0], `❌ Could not read email: ${err.message}`);
    }
  }

  // Process [CALL: number | message] or [CALL_USER: message] tags
  const callRegex = /\[CALL(?:_USER)?:\s*([\s\S]*?)\s*\]/g;
  while ((match = callRegex.exec(processed)) !== null) {
    try {
      const content = match[1];
      // Check if format is "number | message"
      const pipeIndex = content.indexOf("|");
      let toNumber: string | undefined;
      let message: string;
      if (pipeIndex !== -1) {
        toNumber = content.substring(0, pipeIndex).trim();
        message = content.substring(pipeIndex + 1).trim();
      } else {
        message = content;
      }
      const sid = await makeCall(message, toNumber);
      console.log("Phone call initiated:", sid);
      const target = toNumber || "you";
      processed = processed.replace(match[0], `✅ Calling ${target} now.`);
    } catch (err: any) {
      console.error("Call error:", err);
      processed = processed.replace(match[0], `❌ Failed to call: ${err.message}`);
    }
  }

  return processed;
}

// Load profile once at startup
let profileContext = "";
try {
  profileContext = await readFile(join(PROJECT_ROOT, "config", "profile.md"), "utf-8");
} catch {
  // No profile yet — that's fine
}

const USER_NAME = process.env.USER_NAME || "";
const USER_TIMEZONE = process.env.USER_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;

function buildPrompt(
  userMessage: string,
  relevantContext?: string,
  memoryContext?: string,
  recentMessages?: string,
  googleContext?: string
): string {
  const now = new Date();
  const timeStr = now.toLocaleString("en-US", {
    timeZone: USER_TIMEZONE,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  const parts = [
    "You are a personal AI assistant responding via Telegram. Keep responses short and lean — one-liners when possible, detailed only when the question clearly needs it.",
    "\nACTION RULES — what needs approval and what doesn't:" +
    "\n" +
    "\nDO FREELY (no approval needed):" +
    "\n- Read emails, read calendar events" +
    "\n- Create, edit, or delete calendar events" +
    "\n- Remember facts, set goals, mark goals done" +
    "\n- Read files, create files, small edits, non-destructive commands, tests, builds" +
    "\n" +
    "\nSHOW DRAFT + ASK APPROVAL:" +
    "\n- Sending or replying to emails — show the full draft (to, subject, body) and ask: 'Send this?'" +
    "\n- Making phone calls — show the reason/context for the call and ask: 'Call now?' (calls are two-way conversations, not one-way messages)" +
    "\n" +
    "\nWARN + ASK APPROVAL:" +
    "\n- Installing packages, git push, system config changes, overwriting files with large changes" +
    "\n" +
    "\nHARD LIMITS (never do, even if asked — warn and refuse):" +
    "\n- Deleting files or directories, rm -rf, sudo, force-push, drop databases, uninstall packages, touch SSH keys/credentials",
  ];

  if (USER_NAME) parts.push(`You are speaking with ${USER_NAME}.`);
  parts.push(`Current time: ${timeStr}`);
  if (profileContext) parts.push(`\nProfile:\n${profileContext}`);
  if (memoryContext) parts.push(`\n${memoryContext}`);
  if (recentMessages) parts.push(`\n${recentMessages}`);
  if (relevantContext) parts.push(`\n${relevantContext}`);
  if (googleContext) parts.push(`\n${googleContext}`);

  parts.push(
    "\nGOOGLE ACTIONS:" +
      "\nTo perform Google actions, include these tags in your response (processed automatically, replaced with results):" +
      "\n- Create event: [CREATE_EVENT: {\"summary\": \"...\", \"startTime\": \"ISO\", \"endTime\": \"ISO\", \"location\": \"...\"}]" +
      "\n- Delete event: [DELETE_EVENT: eventId]" +
      "\n- Send email: [SEND_EMAIL: {\"to\": \"...\", \"subject\": \"...\", \"body\": \"...\"}]" +
      "\n- Read full email: [READ_EMAIL: messageId]" +
      (isPhoneConfigured() ? "\n- Call the user: [CALL_USER: context/reason for the call] — this starts a two-way voice conversation via ElevenLabs AI. The context is passed to the voice agent so it knows why it's calling." : "") +
      "\nREMINDER: Calendar events and reading emails — just do it. For SEND_EMAIL and CALL_USER — show the reason/context and wait for approval."
  );

  parts.push(
    "\nMEMORY MANAGEMENT:" +
      "\nWhen the user shares something worth remembering, sets goals, or completes goals, " +
      "include these tags in your response (they are processed automatically and hidden from the user):" +
      "\n[REMEMBER: fact to store]" +
      "\n[GOAL: goal text | DEADLINE: optional date]" +
      "\n[DONE: search text for completed goal]"
  );

  parts.push(`\nUser: ${userMessage}`);

  return parts.join("\n");
}

async function sendResponse(ctx: Context, response: string): Promise<void> {
  // Telegram has a 4096 character limit
  const MAX_LENGTH = 4000;

  if (response.length <= MAX_LENGTH) {
    await ctx.reply(response);
    return;
  }

  // Split long responses
  const chunks = [];
  let remaining = response;

  while (remaining.length > 0) {
    if (remaining.length <= MAX_LENGTH) {
      chunks.push(remaining);
      break;
    }

    // Try to split at a natural boundary
    let splitIndex = remaining.lastIndexOf("\n\n", MAX_LENGTH);
    if (splitIndex === -1) splitIndex = remaining.lastIndexOf("\n", MAX_LENGTH);
    if (splitIndex === -1) splitIndex = remaining.lastIndexOf(" ", MAX_LENGTH);
    if (splitIndex === -1) splitIndex = MAX_LENGTH;

    chunks.push(remaining.substring(0, splitIndex));
    remaining = remaining.substring(splitIndex).trim();
  }

  for (const chunk of chunks) {
    await ctx.reply(chunk);
  }
}

// ============================================================
// PHONE CALL CONTEXT — voice-optimized prompts for Claude
// ============================================================

async function buildCallPrompt(
  userMessage: string,
  callHistory: { role: string; content: string }[]
): Promise<string> {
  const now = new Date();
  const timeStr = now.toLocaleString("en-US", {
    timeZone: USER_TIMEZONE,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  // Voice prompt — kept minimal for speed. No memory/calendar/email lookups.
  const parts = [
    "Voice call. SPOKEN conversation — be SHORT, natural, no formatting.",
    `Speaking with ${USER_NAME || "the user"}.${process.env.USER_EMAIL ? " Email: " + process.env.USER_EMAIL + "." : ""} Time: ${timeStr}`,
  ];

  if (profileContext) parts.push(profileContext);

  parts.push(
    "ACTIONS (tags are stripped before speaking, processed in background):" +
      "\n[CREATE_EVENT: {\"summary\":\"...\",\"startTime\":\"ISO\",\"endTime\":\"ISO\"}]" +
      "\n[SEND_EMAIL: {\"to\":\"...\",\"subject\":\"...\",\"body\":\"...\"}]" +
      "\n[REMEMBER: fact] [GOAL: text | DEADLINE: date] [DONE: text]" +
      "\nEmails need confirmation first. Calendar/memory — just do it." +
      "\nALWAYS speak first, then action tags. Example: 'Ik regel het. [CREATE_EVENT: {...}]'"
  );

  if (callHistory.length > 1) {
    const recent = callHistory.slice(-6, -1); // Last 3 exchanges max
    parts.push("Recent:");
    for (const msg of recent) {
      parts.push(`${msg.role === "user" ? "Them" : "You"}: ${msg.content}`);
    }
  }

  parts.push(`Them: "${userMessage}"`);

  return parts.join("\n");
}

// ============================================================
// START
// ============================================================

// Set up phone server with full context access
const phoneDeps: PhoneServerDeps = {
  buildCallPrompt,
  processResponse: async (raw: string) => {
    const afterMemory = await processMemoryIntents(supabase, raw);
    return await processGoogleActions(afterMemory);
  },
  onCallEnd: async (transcript: string) => {
    try {
      // Generate a short summary instead of sending the full transcript
      const summaryPrompt = `Summarize this phone call in 2-3 short sentences. Include key topics discussed and any actions taken or agreed upon. Keep it concise.\n\nTranscript:\n${transcript}`;
      const summary = await callClaude(summaryPrompt);

      if (ALLOWED_USER_ID) {
        await bot.api.sendMessage(
          parseInt(ALLOWED_USER_ID),
          `📞 Call ended.\n\n${summary || transcript.substring(0, 500)}`
        );
      }
      await saveMessage("system", `[Phone call summary] ${summary || transcript.substring(0, 500)}`);
    } catch (err) {
      console.error("Failed to send call summary:", err);
    }
  },
  saveMessage: async (role: string, content: string) => {
    await saveMessage(role, content);
  },
};

startPhoneServer(phoneDeps);
console.log("Starting Claude Telegram Relay...");
console.log(`Authorized user: ${ALLOWED_USER_ID || "ANY (not recommended)"}`);
console.log(`Project directory: ${PROJECT_DIR || "(relay working directory)"}`);

bot.start({
  onStart: () => {
    console.log("Bot is running!");
  },
});
