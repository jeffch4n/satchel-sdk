# Self-hosted Satchel (MCP and A2A)

This folder is a Vercel server for the [Satchel SDK](https://github.com/jeffch4n/satchel-sdk). Copy it into a repository of your own and deploy that copy. The SDK repository itself is the library (`@jeffch4n/satchel-sdk`), not the app to deploy.

## What you get

- **MCP** at `/api/mcp`, with `Authorization: Bearer <sat1_ key>`, or the key in the path (`/api/mcp/sat1_…`) for clients that only take a URL
- **A2A** at `/api/a2a` (same key, or `/api/a2a/sat1_…`). The Agent Card is `/.well-known/agent-card.json`
- **Storage change notifications** at `/api/hooks/sath1_…` (the server creates these URLs)
- **The wake check** at `/api/signal`, for the script Muse runs
- Whatever storage the key points at: a Google Sheet, Postgres, or a GitHub repository

Mint keys from a clone of the SDK. `scripts/mint.ts` covers Postgres and Google Sheets. A GitHub key is sealed in code; see [Self-hosting](https://github.com/jeffch4n/satchel-sdk/blob/main/docs/SELF-HOSTING.md).

Set `SATCHEL_SECRET` and `SATCHEL_URL`. For Google Sheets, also set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Full steps are in that same self-hosting guide.

## What you do not get

One-URL OAuth sign-in, the browser setup, and the manage hub are the hosted app at [https://satchel-orcin.vercel.app](https://satchel-orcin.vercel.app). They are not in this folder.

- An assistant connects there with the MCP URL alone; the person signs in in the browser (`/api/oauth`).
- Setup is `/api/connect`. **Your Satchel** is `/api/connect/manage`.

This example does not serve those routes. A 401 from `/api/mcp` may name an OAuth metadata URL; use a pasted `sat1_` key instead.
