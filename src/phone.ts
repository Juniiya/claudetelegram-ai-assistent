import twilio from "twilio";
import { spawn } from "bun";

const ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || "";
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || "";
const TWILIO_NUMBER = process.env.TWILIO_PHONE_NUMBER || "";
const USER_NUMBER = process.env.USER_PHONE_NUMBER || "";
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || "";
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || "";
const PHONE_SERVER_PORT = parseInt(process.env.PHONE_SERVER_PORT || "8090");

const client = ACCOUNT_SID && AUTH_TOKEN ? twilio(ACCOUNT_SID, AUTH_TOKEN) : null;

// ============================================================
// DEPENDENCIES — provided by relay.ts at startup
// ============================================================

export interface PhoneServerDeps {
  buildCallPrompt: (
    userMessage: string,
    callHistory: { role: string; content: string }[]
  ) => Promise<string>;
  processResponse?: (rawResponse: string) => Promise<string>;
  onCallEnd?: (transcript: string) => Promise<void>;
  saveMessage?: (role: string, content: string) => Promise<void>;
}

let deps: PhoneServerDeps | null = null;

// ============================================================
// TRANSCRIPT TRACKING
// ============================================================

let currentCallTranscript: { role: string; content: string }[] = [];
let currentCallContext: string = "";
let pendingResponse: string | null = null;

// ============================================================
// PUBLIC API
// ============================================================

export function isPhoneConfigured(): boolean {
  return !!(client && TWILIO_NUMBER && USER_NUMBER);
}

/**
 * Start the local HTTP + WebSocket server for Twilio <-> ElevenLabs bridging.
 * Called once at relay startup.
 */
export function startPhoneServer(serverDeps?: PhoneServerDeps): void {
  if (serverDeps) deps = serverDeps;

  if (!ELEVENLABS_API_KEY || !ELEVENLABS_AGENT_ID) {
    console.log("ElevenLabs not configured, phone server not started (Twilio TTS fallback available)");
    return;
  }

  const server = Bun.serve({
    port: PHONE_SERVER_PORT,
    async fetch(req, server) {
      const url = new URL(req.url);

      // TwiML endpoint — Twilio calls this when the call connects
      if (url.pathname === "/twiml") {
        const prompt = url.searchParams.get("prompt") || "";
        const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${req.headers.get("host")}/media-stream">
      <Parameter name="prompt" value="${escapeXml(prompt)}" />
    </Stream>
  </Connect>
</Response>`;
        return new Response(twiml, {
          headers: { "Content-Type": "text/xml" },
        });
      }

      // Custom LLM endpoint — ElevenLabs calls this for AI responses
      // ElevenLabs appends /chat/completions to the URL
      if ((url.pathname === "/llm" || url.pathname === "/llm/chat/completions") && req.method === "POST") {
        return await handleLlmRequest(req);
      }

      // WebSocket upgrade for media stream
      if (url.pathname === "/media-stream") {
        if (server.upgrade(req)) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      return new Response("Not found", { status: 404 });
    },
    websocket: {
      async open(ws) {
        (ws as any)._elWs = null;
        (ws as any)._streamSid = null;
        (ws as any)._prompt = "";
      },
      async message(ws, data) {
        const msg = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));

        if (msg.event === "start") {
          (ws as any)._streamSid = msg.start.streamSid;
          const prompt = msg.start.customParameters?.prompt || "";
          (ws as any)._prompt = prompt;

          // Reset state for new call
          currentCallTranscript = [];
          pendingResponse = null;

          // Get signed URL from ElevenLabs
          try {
            const signedUrlRes = await fetch(
              `https://api.elevenlabs.io/v1/convai/conversation/get_signed_url?agent_id=${ELEVENLABS_AGENT_ID}`,
              { headers: { "xi-api-key": ELEVENLABS_API_KEY } }
            );
            const signedUrlData = await signedUrlRes.json() as { signed_url: string };
            if (!signedUrlData.signed_url) {
              console.error("No signed URL returned:", signedUrlData);
              return;
            }
            const signed_url = signedUrlData.signed_url;

            // Connect to ElevenLabs WebSocket
            const elWs = new WebSocket(signed_url);
            (ws as any)._elWs = elWs;

            elWs.onopen = () => {
              const initMsg = {
                type: "conversation_initiation_client_data",
                conversation_config_override: {
                  tts: {
                    output_format: "ulaw_8000",
                  },
                },
                dynamic_variables: {
                  context: prompt,
                },
              };
              elWs.send(JSON.stringify(initMsg));
            };

            elWs.onmessage = (event: MessageEvent) => {
              const elMsg = JSON.parse(typeof event.data === "string" ? event.data : "{}");
              if (elMsg.type === "audio") {
                const payload = elMsg.audio?.chunk || elMsg.audio_event?.audio_base_64 || "";
                if (payload) {
                  ws.send(JSON.stringify({
                    event: "media",
                    streamSid: (ws as any)._streamSid,
                    media: { payload },
                  }));
                }
              } else if (elMsg.type === "interruption") {
                ws.send(JSON.stringify({
                  event: "clear",
                  streamSid: (ws as any)._streamSid,
                }));
              } else if (elMsg.type === "ping") {
                elWs.send(JSON.stringify({
                  type: "pong",
                  event_id: elMsg.ping_event?.event_id || elMsg.event_id,
                }));
              } else if (elMsg.type === "user_transcript") {
                // Log user's transcribed speech
                const text = elMsg.user_transcript?.text || elMsg.user_transcription_event?.user_transcript || "";
                if (text) {
                  console.log(`📞 User: ${text}`);
                }
              } else if (elMsg.type === "agent_response") {
                // Log agent's response
                const text = elMsg.agent_response?.text || elMsg.agent_response_event?.agent_response || "";
                if (text) {
                  console.log(`📞 AI: ${text}`);
                }
              }
            };

            elWs.onerror = (err: Event) => {
              console.error("ElevenLabs WebSocket error:", err);
            };

            elWs.onclose = async (ev: CloseEvent) => {
              console.log("ElevenLabs WebSocket closed, code:", ev.code, "reason:", ev.reason);

              // Send transcript when call ends
              if (currentCallTranscript.length > 0 && deps?.onCallEnd) {
                const transcript = currentCallTranscript
                  .map(t => `${t.role === "user" ? "Caller" : "AI"}: ${t.content}`)
                  .join("\n");
                try {
                  await deps.onCallEnd(transcript);
                } catch (err) {
                  console.error("Failed to send call transcript:", err);
                }
                currentCallTranscript = [];
              }
            };
          } catch (err) {
            console.error("Failed to connect to ElevenLabs:", err);
          }
        }

        if (msg.event === "media") {
          const elWs = (ws as any)._elWs as WebSocket | null;
          if (elWs && elWs.readyState === WebSocket.OPEN) {
            elWs.send(JSON.stringify({
              user_audio_chunk: msg.media.payload,
            }));
          }
        }

        if (msg.event === "stop") {
          const elWs = (ws as any)._elWs as WebSocket | null;
          if (elWs) elWs.close();
        }
      },
      close(ws) {
        const elWs = (ws as any)._elWs as WebSocket | null;
        if (elWs) elWs.close();
      },
    },
  });

  console.log(`Phone server listening on port ${PHONE_SERVER_PORT}`);
}

// ============================================================
// CUSTOM LLM ENDPOINT — handles ElevenLabs LLM requests
// ============================================================

async function handleLlmRequest(req: Request): Promise<Response> {
  const body = await req.json() as {
    messages?: { role: string; content: string }[];
    stream?: boolean;
  };

  const messages = body.messages || [];

  // Extract conversation history (skip system messages from ElevenLabs)
  const history = messages
    .filter(m => m.role !== "system")
    .map(m => ({ role: m.role, content: m.content }));

  const userMessage = history.filter(m => m.role === "user").pop()?.content || "";

  // If there's a pending response from a previous slow Claude call, deliver it now
  if (pendingResponse) {
    const response = pendingResponse;
    pendingResponse = null;
    console.log(`📞 LLM Claude (delivering pending): ${response.substring(0, 150)}...`);
    return formatLlmResponse(response, body.stream);
  }

  if (!userMessage || !deps?.buildCallPrompt) {
    const fallback = "Hi! How can I help you?";
    return formatLlmResponse(fallback, body.stream);
  }

  // Build prompt with full context (profile, memory, calendar, etc.)
  const prompt = await deps.buildCallPrompt(userMessage, history);

  // Call Claude directly — no filler mechanism (it caused worse UX due to delayed delivery)
  const response = await callClaudeForPhone(prompt);

  // Strip action tags from what ElevenLabs will speak — process them in background
  const actionTagRegex = /\[(CREATE_EVENT|DELETE_EVENT|SEND_EMAIL|READ_EMAIL|CALL_USER|REMEMBER|GOAL|DONE):[^\]]*\]/g;
  const spokenResponse = response.replace(actionTagRegex, "").replace(/\s{2,}/g, " ").trim();

  // Process actions in background (don't block the voice response)
  if (deps.processResponse) {
    deps.processResponse(response).then(async (processed) => {
      // Save the processed version to Supabase
      if (deps?.saveMessage) {
        await deps.saveMessage("user", `[Phone call]: ${userMessage}`);
        await deps.saveMessage("assistant", `[Phone call]: ${processed}`);
      }
    }).catch(err => console.error("Background action processing error:", err));
  } else if (deps.saveMessage) {
    deps.saveMessage("user", `[Phone call]: ${userMessage}`);
    deps.saveMessage("assistant", `[Phone call]: ${spokenResponse}`);
  }

  // Track transcript (spoken part only)
  currentCallTranscript.push({ role: "user", content: userMessage });
  currentCallTranscript.push({ role: "assistant", content: spokenResponse });

  console.log(`📞 LLM User: ${userMessage}`);
  console.log(`📞 LLM Claude: ${spokenResponse.substring(0, 150)}...`);

  return formatLlmResponse(spokenResponse, body.stream);
}

function formatLlmResponse(content: string, stream?: boolean): Response {
  if (stream) {
    // SSE streaming format (single chunk since we have the full response)
    const chunks = [
      `data: ${JSON.stringify({
        id: "chatcmpl-" + Date.now(),
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-" + Date.now(),
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
      `data: [DONE]\n\n`,
    ];
    return new Response(chunks.join(""), {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  }

  // Non-streaming response
  return new Response(JSON.stringify({
    id: "chatcmpl-" + Date.now(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "claude",
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    }],
  }), {
    headers: { "Content-Type": "application/json" },
  });
}

// ============================================================
// CLAUDE CLI FOR PHONE CALLS
// ============================================================

async function callClaudeForPhone(prompt: string): Promise<string> {
  const claudePath = process.env.CLAUDE_PATH || "claude";
  const projectDir = process.env.PROJECT_DIR || "";

  try {
    const proc = spawn(
      [claudePath, "-p", prompt, "--dangerously-skip-permissions", "--output-format", "text"],
      {
        stdout: "pipe",
        stderr: "pipe",
        cwd: projectDir || undefined,
        env: { ...process.env },
      }
    );

    const output = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      console.error("Claude phone error:", stderr);
      return "Sorry, I had trouble processing that. Could you say it again?";
    }

    return output.trim();
  } catch (error) {
    console.error("Claude phone spawn error:", error);
    return "Sorry, something went wrong. Try again.";
  }
}

// ============================================================
// ELEVENLABS AGENT CONFIGURATION
// ============================================================

/**
 * Update ElevenLabs agent to use our custom LLM endpoint.
 * Called before each call to ensure the ngrok URL is current.
 */
async function configureAgentForCustomLLM(ngrokUrl: string): Promise<void> {
  if (!ELEVENLABS_API_KEY || !ELEVENLABS_AGENT_ID) return;

  const llmUrl = `${ngrokUrl}/llm`;

  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/convai/agents/${ELEVENLABS_AGENT_ID}`,
      {
        method: "PATCH",
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          conversation_config: {
            agent: {
              prompt: {
                llm: "custom-llm",
                custom_llm: {
                  url: llmUrl,
                },
              },
            },
          },
        }),
      }
    );

    if (response.ok) {
      console.log(`✅ ElevenLabs agent configured with custom LLM: ${llmUrl}`);
    } else {
      const error = await response.text();
      console.error("Failed to configure ElevenLabs agent:", error);
    }
  } catch (err) {
    console.error("Could not configure ElevenLabs agent:", err);
  }
}

// ============================================================
// MAKE CALLS
// ============================================================

/**
 * Make a call — uses ElevenLabs if configured, otherwise Twilio TTS.
 */
export async function makeCall(message: string, toNumber?: string): Promise<string> {
  if (!client || !TWILIO_NUMBER) {
    throw new Error("Twilio is not configured");
  }

  const destination = toNumber || USER_NUMBER;
  if (!destination) {
    throw new Error("No phone number provided and USER_PHONE_NUMBER is not set");
  }

  // Store context for the custom LLM endpoint
  currentCallContext = message;

  if (ELEVENLABS_API_KEY && ELEVENLABS_AGENT_ID) {
    return makeElevenLabsCall(destination, message);
  }

  return makeTwilioTTSCall(destination, message);
}

async function getNgrokUrl(): Promise<string> {
  const res = await fetch("http://localhost:4040/api/tunnels");
  const data = await res.json() as { tunnels: { public_url: string }[] };
  const https = data.tunnels.find(t => t.public_url.startsWith("https://"));
  if (!https) throw new Error("No ngrok HTTPS tunnel found. Is ngrok running?");
  return https.public_url;
}

async function makeElevenLabsCall(destination: string, context: string): Promise<string> {
  const ngrokUrl = await getNgrokUrl();

  // Update agent to use custom LLM with current ngrok URL
  await configureAgentForCustomLLM(ngrokUrl);

  const call = await client!.calls.create({
    to: destination,
    from: TWILIO_NUMBER,
    url: `${ngrokUrl}/twiml?prompt=${encodeURIComponent(context)}`,
  });

  console.log("ElevenLabs call initiated:", call.sid);
  return call.sid;
}

async function makeTwilioTTSCall(destination: string, message: string): Promise<string> {
  const twiml = `<Response><Say voice="alice" language="nl-NL">${escapeXml(message)}</Say><Pause length="1"/><Say voice="alice" language="nl-NL">${escapeXml(message)}</Say></Response>`;

  const call = await client!.calls.create({
    twiml,
    to: destination,
    from: TWILIO_NUMBER,
  });

  console.log("Twilio TTS call initiated:", call.sid);
  return call.sid;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
