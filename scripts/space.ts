// Shared spaces from the terminal: Postgres spaces, and managing any space.
// Needs SATCHEL_SECRET (the server key) and, for Google Sheets spaces,
// GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. A <credential> is any of your
// agents' sat1_ connectors; it identifies your own Satchel.
//
//   npx tsx --env-file=.env scripts/space.ts list <credential>
//   npx tsx --env-file=.env scripts/space.ts create-postgres <credential> "<space name>" "<your name>" <postgres url> [schema]
//   npx tsx --env-file=.env scripts/space.ts invite-postgres <owner postgres url> <schema>
//   npx tsx --env-file=.env scripts/space.ts join-postgres <credential> <member postgres url> <schema> "<your name>"
//   npx tsx --env-file=.env scripts/space.ts remove <credential> <space> <member name or id> [db role]
//   npx tsx --env-file=.env scripts/space.ts leave <credential> <space>
//   npx tsx --env-file=.env scripts/space.ts delete <credential> <space>      (owner only; deletes it for everyone)
//   npx tsx --env-file=.env scripts/space.ts rules <credential> <space> open|ask|<kinds> [words]
//       kinds your assistants may share without asking, e.g. message,thread
//       words to always hold, e.g. "salary,surprise party"
//   npx tsx --env-file=.env scripts/space.ts held <credential>                (what waits for your approval)
//   npx tsx --env-file=.env scripts/space.ts approve <credential> <held id>
//   npx tsx --env-file=.env scripts/space.ts decline <credential> <held id>
//
// Printed connection URLs are secrets: send them privately, never commit them.
import pg from "pg";
import { ulid } from "ulid";
import { PostgresAdapter } from "../src/adapters/postgres.js";
import { Satchel } from "../src/core/satchel.js";
import { openCredential, openTarget, parseKey } from "../src/server/credentials.js";
import { depsFromEnv } from "../src/server/handler.js";
import { followMove } from "../src/server/move.js";
import { auth as googleAuth } from "@googleapis/sheets";
import { cleanSharingRules, describeShare, pendingShares, SHARE_KINDS } from "../src/core/sharing.js";
import { decideShare } from "../src/server/sharing.js";
import { createPostgresMember, createSpace, deleteSpace, dropPostgresMember, joinSpace, leaveSpace } from "../src/server/spaces.js";

const [command, ...args] = process.argv.slice(2);
const key = parseKey(process.env.SATCHEL_SECRET);
const deps = depsFromEnv();
const closers: (() => Promise<void>)[] = [];

const own = async (credential: string) => {
  const opened = await deps.openStorage(openCredential(credential, key).storage);
  if (opened.close) closers.push(opened.close);
  // A Satchel that moved (e.g. Sheet to Postgres) is followed to its new home.
  const { storage } = await followMove(opened, { key, open: deps.openStorage });
  if (storage.close && storage !== opened) closers.push(storage.close);
  return new Satchel(storage.adapter);
};
const pgSpace = (url: string, schema: string) => {
  const adapter = new PostgresAdapter({ connection: url, schema });
  closers.push(() => adapter.close());
  return adapter;
};
const usage = () => {
  console.error("usage: see the comment at the top of scripts/space.ts");
  process.exit(1);
};

try {
  switch (command) {
    case "list": {
      const manifest = await (await own(args[0] ?? usage())).manifest();
      console.log(`You: ${manifest.owner?.name ?? "(not in any space yet)"} ${manifest.owner?.memberId ?? ""}`);
      for (const s of manifest.spaces ?? []) console.log(`- ${s.name} (${s.id}), joined ${s.joinedAt.slice(0, 10)}`);
      break;
    }
    case "create-postgres": {
      const [credential, spaceName, yourName, url, schemaArg] = args;
      if (!credential || !spaceName || !yourName || !url) usage();
      const schema = schemaArg ?? `satchel_space_${ulid().toLowerCase()}`;
      const adapter = pgSpace(url, schema);
      await adapter.init();
      const link = await createSpace({ priv: await own(credential), key, spaceName, yourName, space: { adapter, target: { kind: "postgres", url, schema } } });
      console.log(`Created ${link.name} (${link.id}) in schema ${schema}.\nInvite someone: scripts/space.ts invite-postgres <url> ${schema}`);
      break;
    }
    case "invite-postgres": {
      const [url, schema] = args;
      if (!url || !schema) usage();
      const pool = new pg.Pool({ connectionString: url });
      closers.push(() => pool.end());
      const member = await createPostgresMember({ ownerUrl: url, schema, query: (sql) => pool.query(sql) });
      console.log(`Login ${member.role} created. Send this privately; they run join-postgres with it:\n\n${member.url}\n\nschema: ${schema}`);
      break;
    }
    case "join-postgres": {
      const [credential, url, schema, yourName] = args;
      if (!credential || !url || !schema || !yourName) usage();
      const link = await joinSpace({ priv: await own(credential), key, yourName, space: { adapter: pgSpace(url, schema), target: { kind: "postgres", url, schema } } });
      console.log(`Joined ${link.name}. Your assistants can use it now.`);
      break;
    }
    case "remove": {
      const [credential, spaceName, who, role] = args;
      if (!credential || !spaceName || !who) usage();
      const manifest = await (await own(credential)).manifest();
      const link = manifest.spaces?.find((s) => s.id === spaceName || s.name.toLowerCase() === spaceName.toLowerCase());
      const target = link && openTarget(link.target, key);
      if (!target) throw new Error(`You aren't in a space "${spaceName}"`);
      const opened = await deps.openStorage(target);
      if (opened.close) closers.push(opened.close);
      const space = new Satchel(opened.adapter);
      const sm = await space.manifest();
      if (sm.members?.find((m) => m.memberId === manifest.owner?.memberId)?.role !== "owner") throw new Error("Only the owner can remove members");
      const member = sm.members?.find((m) => m.memberId === who || m.name.toLowerCase() === who.toLowerCase());
      if (!member) throw new Error(`No member "${who}"`);
      await space.removeMember(member.memberId);
      const dbRole = role ?? member.dbRole;
      if (target.kind === "postgres" && dbRole) {
        const pool = new pg.Pool({ connectionString: target.url });
        closers.push(() => pool.end());
        await dropPostgresMember({ schema: target.schema!, role: dbRole, query: (sql) => pool.query(sql) });
      }
      console.log(
        `Removed ${member.name}. ` +
          (target.kind === "google-sheets" ? "Also remove them from the sheet's sharing in Google Drive." : dbRole ? "Their database login is gone." : "Pass their db role to drop their login too."),
      );
      break;
    }
    case "leave": {
      const [credential, spaceName] = args;
      if (!credential || !spaceName) usage();
      await leaveSpace({
        priv: await own(credential),
        spaceId: spaceName,
        key,
        openSpace: async (t) => {
          const opened = await deps.openStorage(t);
          if (opened.close) closers.push(opened.close);
          return opened.adapter;
        },
      });
      console.log(`Left ${spaceName}. Your own Satchel is unchanged.`);
      break;
    }
    case "delete": {
      const [credential, spaceName] = args;
      if (!credential || !spaceName) usage();
      const result = await deleteSpace({
        priv: await own(credential),
        spaceId: spaceName,
        key,
        openSpace: async (t) => {
          const opened = await deps.openStorage(t);
          if (opened.close) closers.push(opened.close);
          return opened.adapter;
        },
        remove: {
          trashSheet: async (t) => {
            // Move the sheet to the owner's Drive trash (the drive.file scope covers sheets Satchel made).
            const oauth = new googleAuth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
            oauth.setCredentials({ refresh_token: t.refreshToken });
            const token = (await oauth.getAccessToken()).token;
            const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(t.spreadsheetId)}`, {
              method: "PATCH",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: JSON.stringify({ trashed: true }),
            });
            if (!res.ok) throw new Error(`Google Drive said ${res.status}`);
          },
          postgres: (url) => {
            const pool = new pg.Pool({ connectionString: url });
            closers.push(() => pool.end());
            return { query: (sql) => pool.query(sql) };
          },
        },
      });
      console.log(`Deleted ${result.name} for everyone. ${result.storage}`);
      break;
    }
    case "rules": {
      const [credential, spaceName, allow, words] = args;
      if (!credential || !spaceName || !allow) usage();
      const priv = await own(credential);
      const link = (await priv.manifest()).spaces?.find((s) => s.id === spaceName || s.name.toLowerCase() === spaceName.toLowerCase());
      if (!link) throw new Error(`You aren't in a space "${spaceName}"`);
      const kinds = allow.split(",").map((k) => k.trim());
      const unknown = kinds.filter((k) => !(SHARE_KINDS as readonly string[]).includes(k));
      if (allow !== "open" && allow !== "ask" && unknown.length) throw new Error(`Unknown kind: ${unknown.join(", ")}. Use ${SHARE_KINDS.join(", ")}`);
      const rules = cleanSharingRules(
        allow === "open" || allow === "ask"
          ? { mode: allow }
          : { mode: "rules", share: SHARE_KINDS.filter((k) => kinds.includes(k)), contact: true, money: true, words: words?.split(",") },
      );
      await priv.setSpaceRules(link.id, rules);
      console.log(`Sharing rules for ${link.name}: ${JSON.stringify(rules)}`);
      break;
    }
    case "held": {
      const waiting = await pendingShares((await own(args[0] ?? usage())).storage);
      if (!waiting.length) console.log("Nothing is waiting for your approval.");
      for (const h of waiting) {
        console.log(`\n${h.id}  ${h.agent} wants to share with ${h.share.spaceName}, ${h.at.slice(0, 16).replace("T", " ")}`);
        console.log(`  Held because: ${h.share.reasons.join("; ")}`);
        for (const line of describeShare(h.share)) console.log(`  ${line.label}: ${line.text}`);
      }
      break;
    }
    case "approve":
    case "decline": {
      const [credential, id] = args;
      if (!credential || !id) usage();
      const result = await decideShare({
        priv: await own(credential),
        key,
        id,
        decision: command,
        openSpace: async (t) => {
          const opened = await deps.openStorage(t);
          if (opened.close) closers.push(opened.close);
          return opened.adapter;
        },
        wake: { key },
      });
      console.log(result.status === "conflict" ? "It changed in the space meanwhile, so nothing was shared. Ask the assistant to try again." : `${result.status}: ${result.held.share.title}`);
      break;
    }
    default:
      usage();
  }
} finally {
  for (const close of closers) await close().catch(() => undefined);
}
