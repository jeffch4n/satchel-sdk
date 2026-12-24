# Changelog

Notable changes to `@jeffch4n/satchel-sdk`. The GitHub release for a `vX.Y.Z` tag is taken from the matching section below.

## Unreleased

### Added: faster wake-ups

- **MCP Events for ChatGPT and dots.** The MCP server advertises `events` and answers `events/list`, `events/subscribe` and `events/unsubscribe` for one event, `message.received`. Delivery is a signed webhook (Standard Webhooks), sent when the message is saved. The event says who wrote and in which space, never the text. The callback must echo a challenge first. Subscriptions last a day by default, 7 days at most, and are renewed by the app; they are kept sealed in the user's own manifest (`WakeEndpoint.mode` `"events"`).
- **A wake script for Muse.** `satchel_wake_setup` with `action: "script"` returns a short bash script for Muse's hooks. Once a minute it asks `GET /api/signal` (`handleSignalRequest`) whether there is a new unread message, and starts the assistant only then. Its key (`satg1_`) can do nothing else. While a Google Sheet hasn't changed, a check costs one Drive request and no Sheets quota (`StorageAdapter.changeToken`, optional).
- One events subscription or script covers the user's own Satchel and every shared space, including spaces joined later. `stopWakingInSpaces` removes an assistant's endpoints from shared spaces when it is disconnected.
- Hosts need a new route for the script: see `examples/vercel/api/signal.ts`.

### Added (sharing rules and approvals)

- Each person can set sharing rules for each shared space (`SharingRules` on the space's link in their private manifest, `Satchel.setSpaceRules`). The MCP server checks every write, message, capture and forget their assistants make there, and holds what falls outside the rules in the person's private log until they decide. Without rules, nothing changes.
- `pendingShares`, `describeShare` and `decideShare` list, show and settle held requests. `scripts/space.ts` has `rules`, `held`, `approve` and `decline`.
- `askFirst` on `satchel_write`, `satchel_capture` and `satchel_send_message` lets an assistant hold something itself. `satchel_inbox` with `sent: true` shows what is held and what was decided.
- `HandlerDeps.approvalsUrl` is the page assistants send the person to.
- Log actions `hold`, `approve` and `decline`, and `LogEvent.share`. They appear only in private logs. An adapter that stores log events by column must keep `share`; the conformance suite checks it.

### Performance (Sheets Log archive)

- The Sheets Log no longer grows without limit. Once it passes 1,000 rows (`LOG_ARCHIVE_AT`), the write that crosses the limit moves rows older than a week to a "Log archive" tab, keeping at least the newest 200 in the Log. The move is one guarded write: the rows are appended to the archive and deleted from the Log together, and the write lands only if nobody wrote since the Log was read. It doesn't run without revision claims. Writes read only the Log, so a save no longer slows down as history grows. A retry from the last week is still recognized.
- `readLog` returns the archive and the Log together, oldest first, so history, export, moves and message replies are unchanged. A `since` filter that starts inside the Log skips reading the archive.
- `GoogleSheetsClient.write` sends adjacent row deletes as one range.

### Performance (cold starts and background work)

- `HandlerDeps.waitUntil`: when set (for example Vercel's or Cloudflare's `waitUntil`), the MCP and A2A handlers renew storage change notifications and close storage after the response is sent, so a renewal never delays an agent's answer. Without it, behaviour is unchanged.
- The Google API library loads on first use instead of at import. A request that never opens a sheet (MCP `initialize`, `tools/list`) skips it; importing the SDK took about 20% less time in local measurements (162ms to 128ms on average).

### Performance

- A Google Sheets write tool call takes 2 reads instead of 3. The MCP handler tells the adapter a write is coming (`StorageAdapter.expectWrites`, optional), and the Sheets adapter then reads the Log in the same request as the records.
- The MCP handler keeps Postgres pools between requests on a warm instance (`sharedPostgresPool`, at most 50, idle connections close after 30 seconds), so a call no longer pays a new connection and TLS handshake. `depsFromEnv(env, { onPostgresPool })` lets a host attach each pool, for example to Vercel's `attachDatabasePool`.

### Fixed

- Google Sheets writes no longer race. Each write claims the sheet's next revision (developer metadata on the spreadsheet) in the same atomic request as its rows, so a write planned on a stale read, including one aimed at a row that another writer's delete moved, is refused whole and planned again on a fresh read. A claimed write needs no read-back: a write tool call is now 1 read and 1 write. Four lost races in a row give `StorageBusyError`. `SheetsClient.read` may return a `revision` and `write` takes an optional `WriteGuard`; clients without them keep the read-back below.
- Google Sheets reads a version-checked write back. If another writer owns the row, the loser gets `VersionConflictError` (the same error as Postgres) and that write is not kept. A retry of a key that landed is still a replay. One window remains: a write that lands after the other writer has already read its own token back can still overwrite the row. Postgres has no such window.

## 0.2.0 - 2026-12-07

### Added

- A space's owner can delete it for everyone. `Satchel.deleteShared` clears members and grants and sets `space.deletedAt`. `deleteSpace` removes the storage (the Sheet goes to Drive trash, the Postgres schema and member logins are dropped, the GitHub repo is emptied) and unlinks the space. Members' Satchels drop a deleted space on their next call, `joinSpace` refuses one, and leaving still works when the space cannot be reached. `scripts/space.ts` accepts `delete`.
- Storage-change notifications. A Google Drive watch on a Satchel sheet, or a `pg_net` trigger in Postgres, calls `/api/hooks/sath1_…` and wakes recipients of messages that no Satchel server has woken yet (`wokenAt`). Channel state lives in the store's manifest. Drive channels renew lazily on agent calls and on notifications, so the server stays stateless.

### Changed

- Storage failures from the MCP handler include a short, secret-free reason and a category (`storage_auth`, `storage_unreachable`, `storage_not_found`, `storage_private_address`) instead of a bare "Internal error".

### Security

- Hosted servers refuse private database addresses. A Postgres URL supplied by a user is checked when the socket connects, and the connection is refused for private, local, and metadata addresses and for Unix sockets. Self-hosters can opt out with `SATCHEL_ALLOW_PRIVATE_DATABASES=1`. `checkPostgresUrl` accepts `publicOnly` for the same check before connecting.

### Fixed

- Any Google Drive refusal while registering a change notification (an HTTP 4xx other than 429) is treated as unavailable, so Satchel does not retry it on every request. It tries again a day later. Previously only HTTP 403 was treated this way.
- Install instructions and the A2A extension URI point at this public SDK. The app repository is private, so links no longer target `jeffch4n/satchel`. Install from npm, or pin a tagged release from git with `#v0.2.0`.

## 0.1.0 - 2026-12-05

Initial public release, extracted from jeffch4n/satchel: the portable context format, Google Sheets, Postgres, GitHub, and in-memory adapters, the conformance suite, the stateless MCP server, and A2A.
