// Connect a Google account for the demo: sign in, create the Satchel sheet in
// your own Drive, grant agents, and print each agent's connector.
//
//   npx tsx --env-file=.env scripts/connect-google.ts grok grok-bot muse
//
// Needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and SATCHEL_SECRET in .env.
// The printed credentials are secrets: paste them into your agents, never into the repo.
import { createServer } from "node:http";
import { auth as googleAuth } from "@googleapis/sheets";
import { GoogleSheetsClient, SheetsAdapter } from "../src/adapters/sheets.js";
import { Satchel, USER } from "../src/core/satchel.js";
import { parseKey, sealCredential } from "../src/server/credentials.js";

const PORT = 8765;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "https://www.googleapis.com/auth/drive.file";

const agents = process.argv.slice(2);
if (!agents.length) {
  console.error("usage: connect-google.ts <agent> [agent...]   e.g. grok grok-bot muse");
  process.exit(1);
}
const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SATCHEL_SECRET, SATCHEL_URL } = process.env;
if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) throw new Error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET");
const key = parseKey(SATCHEL_SECRET);

const oauth = new googleAuth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, REDIRECT);
const url = oauth.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: [SCOPE] });

const code = await new Promise<string>((resolve, reject) => {
  const server = createServer((req, res) => {
    const params = new URL(req.url ?? "/", REDIRECT).searchParams;
    const value = params.get("code");
    res.end(value ? "Signed in. You can close this tab." : `Sign-in failed: ${params.get("error")}`);
    server.close();
    value ? resolve(value) : reject(new Error(params.get("error") ?? "no code"));
  }).listen(PORT, "127.0.0.1");
  console.log(`\nOpen this link and sign in with Google:\n\n${url}\n`);
});

const { tokens } = await oauth.getToken(code);
if (!tokens.refresh_token) throw new Error("Google returned no refresh token; remove the app's access and try again");
oauth.setCredentials(tokens);

const spreadsheetId = await GoogleSheetsClient.create(oauth, "Satchel");
const satchel = new Satchel(new SheetsAdapter(new GoogleSheetsClient(oauth, spreadsheetId)));
await satchel.init();
for (const agent of agents) {
  await satchel.grant({ agent, read: ["preference", "memory", "thread", "message"], write: ["memory", "thread", "message"] });
}
await satchel.write(
  {
    type: "thread",
    title: "Try Satchel",
    decided: ["Satchel is set up in my own Google Sheet"],
    open: ["Does context carry between my assistants?"],
    next: "Add something here from one assistant, then ask another one about it",
  },
  { agent: USER },
);

const base = (SATCHEL_URL ?? "https://YOUR-DEPLOYMENT.vercel.app").replace(/\/$/, "");
console.log(`\nCreated your sheet: https://docs.google.com/spreadsheets/d/${spreadsheetId}\n`);
for (const agent of agents) {
  const cred = sealCredential(
    { v: 1, agent, storage: { kind: "google-sheets", spreadsheetId, refreshToken: tokens.refresh_token }, iat: new Date().toISOString() },
    key,
  );
  console.log(`${agent}\n  URL:          ${base}/api/mcp\n  Bearer token: ${cred}\n  URL only:     ${base}/api/mcp/${cred}\n`);
}
console.log("Keep these private. Anyone with one can act as that agent on your sheet.");
