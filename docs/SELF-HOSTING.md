# Self-hosting Satchel

You can run your own Satchel server instead of the hosted one. Your agents then talk only to your server, and your server talks only to your own Sheet or Postgres. It takes about 15 minutes.

## 1. Deploy the server

1. Copy [`examples/vercel/`](../examples/vercel) into a new repository of your own.
2. Import it in [Vercel](https://vercel.com/new). Leave the framework as **Other**.
3. Add environment variables:
   - `SATCHEL_SECRET` (mark it **Sensitive**): a random passphrase of at least 32 characters, or 32 bytes in base64. If it leaks, replace it: every connector stops working and you mint new ones.
   - `SATCHEL_URL`: the deployment's production URL.
   - For Google Sheets only: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (step 2).
   - Optional: `SATCHEL_STORAGE_WATCH=0` turns off storage change notifications (see [A2A.md](A2A.md#messages-written-straight-into-storage)).
4. Deploy. The MCP endpoint is `<SATCHEL_URL>/api/mcp`, and the A2A Agent Card is at `<SATCHEL_URL>/.well-known/agent-card.json`.

Any host that runs Web-standard `Request`/`Response` handlers works too: call `handleMcpRequest(req, depsFromEnv())`.

## 2. Storage

**Postgres (Supabase, Neon, or your own).** Nothing else to set up: tables are created on first use. The server refuses databases on private or local addresses (`localhost`, `10.x`, `192.168.x`, Unix sockets), because on a shared server those URLs come from other people. If your database is on a private network, set `SATCHEL_ALLOW_PRIVATE_DATABASES=1`. Mint a connector per agent, from a clone of this SDK:

```sh
SATCHEL_SECRET=... npx tsx scripts/mint.ts muse postgres "postgres://user:password@host/db"
```

**Google Sheets.** Create a Google OAuth client:

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Sheets API**, and the **Google Drive API** if you want messages written straight into the sheet to wake agents.
2. **Google Auth Platform:** set up branding, choose **External**, add yourself as a test user, and add the scope `.../auth/drive.file`. Satchel then sees only the files it creates.
3. **Clients → Create client → Web application.** Add the redirect URI `http://127.0.0.1:8765/callback`.
4. Put the client ID and secret in `.env` (see `.env.example`) and in your server's environment.
5. Run `npx tsx --env-file=.env scripts/connect-google.ts muse dots`. It creates a **Satchel** sheet in your Drive and prints a connector for each agent.

Each connector is a secret: treat it like a password and never commit it.

## 3. Add Satchel to your agents

Give each agent its remote MCP URL `<SATCHEL_URL>/api/mcp` and the header `Authorization: Bearer <connector>`. For clients that only take a URL, use `<SATCHEL_URL>/api/mcp/<connector>`. Agents without MCP can be handed context with `satchel_handoff` text pasted from another agent.

## Shared spaces and moving to Postgres

`scripts/space.ts` creates, joins and leaves shared spaces from the terminal; see [SHARED-SPACES.md](SHARED-SPACES.md). `scripts/migrate.ts sheets-to-postgres` copies everything, including versions and history, from a sheet to Postgres, and `scripts/migrate.ts export` writes any Satchel to portable Markdown and JSONL files. After a move, mint new connectors that point at Postgres.
