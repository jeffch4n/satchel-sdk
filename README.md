# Satchel SDK

Satchel keeps one body of context (preferences, memories, active threads and messages between agents) in sync across your always-on agents, such as Muse and Dots. The context lives in storage **the user** owns: a Google Sheet in their own Drive, their own Postgres, or their own GitHub repository. Satchel never stores it.

This SDK is the open engine behind Satchel:

- the portable context format and the rules every writer follows,
- storage adapters for Google Sheets, Postgres (Supabase and Neon work) and a GitHub repository, plus an in-memory one,
- a conformance suite for writing your own adapter,
- a stateless MCP server and an [A2A](https://a2a-protocol.org) endpoint, so you can self-host those.

The hosted app at [https://satchel-orcin.vercel.app](https://satchel-orcin.vercel.app) is built on this SDK. It adds what this repository does not ship: one-URL OAuth sign-in, the browser setup, and the manage hub.

## Self-host, or use the hosted app

**Self-hosting** [`examples/vercel`](examples/vercel) gives you:

- MCP (`/api/mcp`) and A2A (`/api/a2a`, Agent Card at `/.well-known/agent-card.json`), plus storage change notifications
- the storage adapters: Google Sheets, Postgres, a GitHub repository, and an in-memory one for tests
- a pasted `sat1_` key, sent as `Authorization: Bearer <key>` or as the last segment of the MCP or A2A URL (`/api/mcp/sat1_…`)

**Hosted only**, at [https://satchel-orcin.vercel.app](https://satchel-orcin.vercel.app):

- one-URL OAuth sign-in, so an assistant connects with the MCP URL alone and the person signs in in the browser
- the browser setup (`/api/connect`)
- the manage hub, **Your Satchel** (`/api/connect/manage`)

`examples/vercel` does not implement those. A 401 from the self-hosted MCP endpoint may name an OAuth metadata URL; nothing in the example serves it. Use a pasted key. Details: [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Install

From npm, which ships the built package:

```sh
npm install @jeffch4n/satchel-sdk
```

Or pin a release tag from git. A git install builds on install. Node 20 or later.

```sh
npm install github:jeffch4n/satchel-sdk#v0.2.0
```

## Use it as a library

```ts
import { Satchel, SheetsAdapter, GoogleSheetsClient, PostgresAdapter, migrate, USER } from "@jeffch4n/satchel-sdk";

// Beginner: a Google Sheet in the user's own Drive (OAuth scope: drive.file)
const spreadsheetId = await GoogleSheetsClient.create(auth);
const satchel = new Satchel(new SheetsAdapter(new GoogleSheetsClient(auth, spreadsheetId)));
await satchel.init();
await satchel.grant({ agent: "muse", read: ["preference", "thread"], write: ["thread"] });

await satchel.write(
  { type: "thread", title: "Japan trip", decided: ["Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" },
  { agent: USER },
);

// Later, move to Postgres with nothing lost
await migrate(satchel.storage, new PostgresAdapter({ connection: process.env.DATABASE_URL! }));
```

## Rules Satchel enforces

- **Writers send the version they read.** A stale write is not applied. Postgres rejects it in the same transaction as the write. Google Sheets has no conditional cell update, so the adapter writes the row with a writer token and reads it back; if another writer owns the row, the loser gets the same conflict and the winner's row stays. One window remains: a write that lands after the other writer has already read its own token back can still overwrite it. [Shared spaces](docs/SHARED-SPACES.md#conflict-handling) spells that out. Both versions are kept, and `conflicts()` lists them for the user.
- **Retries are safe.** The same idempotency key is never applied twice.
- **Leaving a field out never erases it.** Deleting is a separate, explicit call.
- **Only a user statement or evidence can confirm.** Setting `status: "confirmed"` needs `confirmedBy`.
- **Agents see only what they're granted, and never `private` records.**
- **Everything is logged**, with the agent that wrote it, so any change can be reviewed or undone.

## What's here

| Path | What it is |
| --- | --- |
| `src/core/types.ts` | Record types: `preference`, `memory`, `thread`, `message` |
| `src/core/adapter.ts` | `StorageAdapter`, the contract every backend implements |
| `src/core/satchel.ts` | `Satchel`: merge rules, status rules, per-agent grants, privacy, conflicts, the agent inbox |
| `src/core/capture.ts`, `recall.ts`, `profile.ts`, `handoff.ts` | Capturing facts as suggestions, recall and search, the standing profile, and the handoff |
| `src/core/files.ts` | The portable file export (Markdown + front matter, JSONL log) and `migrate()` |
| `src/adapters/` | Google Sheets, Postgres, GitHub and in-memory backends |
| `src/server/` | The MCP server: tools, request handler, sealed credentials, shared spaces, moving a Satchel from Sheets to Postgres, storage change notifications (`watch.ts`) |
| `src/a2a/` | A2A: Agent Card, JSON-RPC endpoint, and wake-ups |
| `src/testing/conformance.ts` | The suite any adapter must pass |
| `examples/vercel/` | Self-hosted MCP and A2A. Paste a `sat1_` key. No OAuth sign-in, browser setup, or manage hub |

## Self-host the server

Copy [`examples/vercel`](examples/vercel) into a repository of your own and deploy that. Do not deploy this SDK repository as the server: it is the library the example depends on.

The MCP server is one stateless serverless function. It keeps nothing between requests: each agent's credential (`sat1_…`) is sealed with your `SATCHEL_SECRET` and holds the agent's name and the user's storage location. Connect with that pasted key, or with `Authorization: Bearer`. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md). One-URL sign-in and Your Satchel are the [hosted app](https://satchel-orcin.vercel.app).

MCP tools: `satchel_handoff`, `satchel_recall`, `satchel_list`, `satchel_get`, `satchel_write`, `satchel_capture`, `satchel_forget`, `satchel_conflicts`, `satchel_send_message`, `satchel_inbox`, `satchel_mark_read`, `satchel_wake_setup` and `satchel_spaces`. Agents can't delete, can't read private records, and can't confirm anything without the user's word or evidence. More: [docs/A2A.md](docs/A2A.md), [docs/SHARED-SPACES.md](docs/SHARED-SPACES.md).

## Write your own adapter

Implement `StorageAdapter` and run the conformance suite against it with [Vitest](https://vitest.dev):

```ts
import { conformance } from "@jeffch4n/satchel-sdk/testing";
conformance("my-store", async () => new MyStoreAdapter(/* a fresh, empty store */));
```

## Develop

```sh
npm install
npm run typecheck
DATABASE_URL=postgres://postgres:postgres@localhost/satchel_test npm test   # Postgres tests skip without it
```

Never commit real secrets, tokens or connection URLs: this repository is public, and CI runs a secret scan. See [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)
