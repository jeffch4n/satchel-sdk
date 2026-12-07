# Satchel SDK

Satchel keeps one body of context (preferences, memories, active threads and messages between agents) in sync across your always-on agents, such as Muse and Dots. The context lives in storage **the user** owns: a Google Sheet in their own Drive, their own Postgres, or their own GitHub repository. Satchel never stores it.

This SDK is the open engine behind Satchel:

- the portable context format and the rules every writer follows,
- storage adapters for Google Sheets, Postgres (Supabase and Neon work) and a GitHub repository, plus an in-memory one,
- a conformance suite for writing your own adapter,
- a stateless MCP server and an [A2A](https://a2a-protocol.org) endpoint, so you can self-host the whole thing.

The hosted Satchel app (sign-in, setup app) is built on this SDK.

## Install

```sh
npm install github:jeffch4n/satchel-sdk
```

It builds on install. Node 20 or later. To pin a version, add `#<commit>` or, once releases are tagged, `#v0.1.0`.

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
| `examples/vercel/` | A ready-to-deploy self-hosted server |

## Self-host the server

The MCP server is one stateless serverless function. It keeps nothing between requests: each agent's credential (`sat1_…`) is sealed with your `SATCHEL_SECRET` and holds the agent's name and the user's storage location. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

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
