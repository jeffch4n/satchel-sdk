// Mint an agent credential for development, until the setup app does this.
//   SATCHEL_SECRET=... npx tsx scripts/mint.ts grok postgres "postgres://..."
//   SATCHEL_SECRET=... npx tsx scripts/mint.ts grok google-sheets <spreadsheetId> <refreshToken>
import { parseKey, sealCredential, type StorageTarget } from "../src/server/credentials.js";

const [agent, kind, a, b] = process.argv.slice(2);
if (!agent || !kind || !a) {
  console.error("usage: mint.ts <agent> postgres <url> | google-sheets <spreadsheetId> <refreshToken>");
  process.exit(1);
}
const storage: StorageTarget =
  kind === "postgres" ? { kind, url: a } : { kind: "google-sheets", spreadsheetId: a, refreshToken: b ?? "" };
console.log(sealCredential({ v: 1, agent, storage, iat: new Date().toISOString() }, parseKey(process.env.SATCHEL_SECRET)));
