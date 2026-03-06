import { google } from "googleapis";

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN || "";

function getAuth() {
  const oauth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET);
  oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });
  return oauth2Client;
}

// ── Calendar ──────────────────────────────────────────────

const calendar = () => google.calendar({ version: "v3", auth: getAuth() });

export async function listCalendarEvents(
  timeMin?: string,
  timeMax?: string,
  maxResults = 10
) {
  const now = new Date();
  const res = await calendar().events.list({
    calendarId: "primary",
    timeMin: timeMin || now.toISOString(),
    timeMax: timeMax || new Date(now.getTime() + 7 * 86400000).toISOString(),
    maxResults,
    singleEvents: true,
    orderBy: "startTime",
  });
  return res.data.items || [];
}

export async function createCalendarEvent(opts: {
  summary: string;
  location?: string;
  description?: string;
  startTime: string; // ISO string
  endTime: string;   // ISO string
}) {
  const res = await calendar().events.insert({
    calendarId: "primary",
    requestBody: {
      summary: opts.summary,
      location: opts.location,
      description: opts.description,
      start: { dateTime: opts.startTime, timeZone: process.env.USER_TIMEZONE || "Europe/Amsterdam" },
      end: { dateTime: opts.endTime, timeZone: process.env.USER_TIMEZONE || "Europe/Amsterdam" },
    },
  });
  return res.data;
}

export async function deleteCalendarEvent(eventId: string) {
  await calendar().events.delete({ calendarId: "primary", eventId });
}

// ── Gmail ─────────────────────────────────────────────────

const gmail = () => google.gmail({ version: "v1", auth: getAuth() });

export async function listEmails(query = "", maxResults = 10) {
  const res = await gmail().users.messages.list({
    userId: "me",
    q: query,
    maxResults,
  });
  const messages = res.data.messages || [];
  const results = [];
  for (const msg of messages) {
    const full = await gmail().users.messages.get({
      userId: "me",
      id: msg.id!,
      format: "metadata",
      metadataHeaders: ["From", "Subject", "Date"],
    });
    const headers = full.data.payload?.headers || [];
    results.push({
      id: msg.id,
      from: headers.find((h) => h.name === "From")?.value || "",
      subject: headers.find((h) => h.name === "Subject")?.value || "",
      date: headers.find((h) => h.name === "Date")?.value || "",
      snippet: full.data.snippet || "",
    });
  }
  return results;
}

export async function readEmail(messageId: string) {
  const res = await gmail().users.messages.get({
    userId: "me",
    id: messageId,
    format: "full",
  });
  const headers = res.data.payload?.headers || [];
  const parts = res.data.payload?.parts || [];
  let body = res.data.snippet || "";
  for (const part of parts) {
    if (part.mimeType === "text/plain" && part.body?.data) {
      body = Buffer.from(part.body.data, "base64").toString("utf-8");
      break;
    }
  }
  return {
    id: messageId,
    from: headers.find((h) => h.name === "From")?.value || "",
    to: headers.find((h) => h.name === "To")?.value || "",
    subject: headers.find((h) => h.name === "Subject")?.value || "",
    date: headers.find((h) => h.name === "Date")?.value || "",
    body,
  };
}

export async function sendEmail(opts: {
  to: string;
  subject: string;
  body: string;
}) {
  const raw = Buffer.from(
    `To: ${opts.to}\r\nSubject: ${opts.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${opts.body}`
  ).toString("base64url");
  const res = await gmail().users.messages.send({
    userId: "me",
    requestBody: { raw },
  });
  return res.data;
}
