/**
 * Google OAuth2 auth flow using localhost redirect.
 * Run: bun run scripts/google-auth.ts
 * Opens a browser URL, you log in, the code is captured automatically.
 */
import { google } from "googleapis";

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = "http://localhost:8085";

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in .env");
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  scope: [
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/gmail.modify",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/calendar.events",
  ],
  prompt: "consent",
});

console.log("\nOpen this URL in your browser:\n");
console.log(authUrl);
console.log("\nWaiting for authorization...\n");

const server = Bun.serve({
  port: 8085,
  async fetch(req) {
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");

    if (error) {
      console.error(`\nAuthorization error: ${error}`);
      setTimeout(() => process.exit(1), 100);
      return new Response("Authorization failed. You can close this tab.", {
        headers: { "Content-Type": "text/html" },
      });
    }

    if (!code) {
      return new Response("Waiting for authorization...", { status: 400 });
    }

    try {
      const { tokens } = await oauth2Client.getToken(code);
      console.log("Success! Add this to your .env file:\n");
      console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}`);
      setTimeout(() => process.exit(0), 100);
      return new Response(
        "<h2>Authorization successful!</h2><p>You can close this tab and return to the terminal.</p>",
        { headers: { "Content-Type": "text/html" } }
      );
    } catch (err: any) {
      console.error(`\nFailed to get token: ${err.message}`);
      setTimeout(() => process.exit(1), 100);
      return new Response("Failed to exchange code for token.", { status: 500 });
    }
  },
});

console.log(`Local server listening on ${REDIRECT_URI}`);
