# Shared spaces

**Status:** the engine on `main` and the hosted app at [https://satchel-orcin.vercel.app](https://satchel-orcin.vercel.app) are described in [What's built](#whats-built). Record types and writer rules live in this repository (`src/core/types.ts` and the [README](../README.md)). Format version 3 is the shared-space manifest; a version 1 or 2 manifest still reads as a private space.

This SDK is the engine. One-URL OAuth sign-in, the browser setup, and the manage hub (**Your Satchel**) are the hosted app. [`examples/vercel`](../examples/vercel) does not serve them. See the [README](../README.md#self-host-or-use-the-hosted-app).

## What's built

| Piece | Status |
| --- | --- |
| Format v3: manifest `space`, `members`, `owner`, `spaces`; `thread.assignee`; member-addressed messages | Built |
| Several spaces per connector, through the space list in the private manifest (no new connector on join) | Built |
| Tools: `satchel_spaces`, and `space` on every tool; privacy rules enforced by the server | Built |
| Google Sheets spaces: create and invite by email (`/api/connect/space`), join through the Google Picker (`/api/connect/join`) | Built on the hosted app. Needs the Drive API and `GOOGLE_API_KEY` / `GOOGLE_APP_ID`. The SDK exports `createSpace` and `joinSpace`; `examples/vercel` does not serve these routes |
| Postgres: create, invite with a login per member, join, remove (`scripts/space.ts`) | Built |
| GitHub: a repository as a Satchel store | The adapter is in this SDK, and deleting a space empties the repo. Creating and joining a GitHub space is the hosted setup page. `scripts/space.ts` does not mint a GitHub space; it can list, leave, remove, and delete a space the credential is already in |
| Leave a space, remove a member | Built in `scripts/space.ts` and on Your Satchel. The script leaves a Sheets member's Drive sharing as a manual step in Google Drive. Your Satchel can revoke that Drive permission when you enter their Google email. Removing someone from a GitHub space does not remove them as a repo collaborator |
| Delete a space (owner only) | Built: Your Satchel and `scripts/space.ts delete`. Members and grants are removed and the manifest is marked `space.deletedAt`; members' links drop on their next visit. Storage: Sheet to Drive trash, Postgres schema and member logins dropped, GitHub repo emptied |
| Hosted setup and manage hub | Built at [satchel-orcin.vercel.app](https://satchel-orcin.vercel.app): browser setup (`/api/connect`), one-URL OAuth (`/api/oauth`), Your Satchel (`/api/connect/manage`) |
| Recent activity with undo, and resolving a conflict in the browser | Built on Your Satchel for the private Satchel. Not a per-space activity feed |
| Per-space permissions grid (each assistant against each space) | Not built. A member's role is `owner`, `editor`, or `reader`. An assistant's grant can narrow that further |
| Sharing rules and approvals: each person decides what their assistants may share in a space without asking, and the server holds the rest | Built. See [Sharing rules and approvals](#sharing-rules-and-approvals) |
| Append operations on threads (`addOpen`, `addDecided`, `removeOpen`) | Built |
| Sheets write claims | Built. Every write claims the sheet's next revision in the same atomic request as its rows, so a write planned on an old read is refused whole and planned again. A stale version gets `VersionConflictError`, the same error as Postgres. Details in [Conflict handling](#conflict-handling) |
| Hand-edit hashes | Built. The Sheets adapter stores `row_hash` and treats a changed hash as a conflict |
| Owner transfer | Not built |
| A2A wake-ups in a shared space, using endpoints in the space's own manifest | Built (see [A2A.md](A2A.md)) |

## The idea

Two people's assistants can work on the same context without talking to each other directly. Each person keeps their own **private Satchel**, and they also share a **shared space**, a second Satchel that both of their assistants can open. Assistants leave things there for each other: a message ("Ask whether Saturday works"), a task in a shared thread ("Book the venue", assigned to one member), or a shared preference ("No peanuts").

A person can belong to several spaces (a household, a trip, a project). Each space is its own store, owned by whoever created it, and works like a private Satchel: same records, same rules, same export.

The constraints stay: people own their storage, there is no local-disk backend, the MCP server is a stateless serverless function, and the server stores no context.

## Goals

1. Two or more people's assistants can read and write one shared body of context.
2. Nothing in a private Satchel reaches a shared space unless the person asks for it in the moment.
3. Each member can leave, or be removed, without anyone else's private data being touched.
4. Assistants keep one connector each. Adding a space does not mean re-adding Satchel to every assistant.
5. A space is one store: a Google Sheet, a Postgres schema, or a GitHub repository. A space can be migrated like any Satchel.

Not goals: a live channel where one assistant waits on another's reply (wake-ups are [A2A](A2A.md); waiting is not built), one space that spans more than one backend, and public spaces.

## Concepts

| Term | Meaning |
| --- | --- |
| **Space** | One Satchel store: a Google Sheet, a Postgres schema, or a GitHub repository. Every person has one `private` space. Any others are `shared`. |
| **Owner** | The member whose Drive, database, or repository holds the space. They can delete it and can remove members. |
| **Member** | A person in a shared space. Has a stable random `memberId` (for example `mem_01J…`) and a display name. No email is stored in the space. |
| **Agent** | One of a member's assistants. Inside a space it is always named `memberId/agent`, so one member's `muse` and another's `muse` are different writers. |
| **Role** | `owner`, `editor` (assistants may write) or `reader` (assistants may only read). Set per member. |

## Data model

The record types and rules stay as they are, including the `message` type behind the assistant inbox (format 2). Format version 3 adds the fields below.

### Manifest

```jsonc
{
  "format": "satchel",
  "formatVersion": 3,
  "space": { "id": "spc_01J…", "name": "Home", "kind": "shared" },  // kind: "private" | "shared"
  "members": [
    { "memberId": "mem_A", "name": "Sam", "role": "owner",  "joinedAt": "…" },
    { "memberId": "mem_B", "name": "Riley", "role": "editor", "joinedAt": "…" }
  ],
  "grants": [
    { "agent": "mem_A/muse", "read": ["preference", "thread", "message"], "write": ["thread", "message"] },
    { "agent": "mem_B/muse", "read": ["preference", "thread", "message"], "write": ["thread", "message"] }
  ]
}
```

A version 1 or 2 manifest reads as a private space with one implicit owner, so existing Satchels keep working unchanged.

Members live in the manifest, not in a separate sheet tab. A Sheets space uses the same tabs as a private Satchel (Manifest, Preferences, Memories, Threads, Messages, Log, and Log archive once the Log grows past 1,000 rows).

By default every assistant of a member gets what the member's role allows, so an assistant connected later works in the member's spaces without another step. An explicit grant for `memberId/agent` narrows that assistant further. An assistant's access can never exceed its member's role, and a removed member's assistants are refused even if a stale grant is left behind.

### Messages between members

Notes between people's assistants use the existing `message` record type (`to`, `readBy`, `replyTo`, `threadId`, `expiresAt`, write-once text). A shared space widens who `to` can name:

| `to` in a shared space | Reaches |
| --- | --- |
| `mem_B/muse` | One assistant of one member |
| `mem_B` | Every assistant of that member, each with its own read state |
| `all` | Every assistant of every member |

`readBy` holds full writer names (`mem_B/muse`). Read state counts per member: once any of a member's assistants has read a message, that member has, and once every member it was for has read it (for `all`, every member but the sender), it is deleted from the space's storage. The log keeps the last copy, so replies still work. Unread messages still expire. Messages are deliberately small. Anything longer-lived belongs in a thread or a preference.

### Additions to existing types

- `thread.assignee`: optional `memberId` for who owns the next step. Handoffs say "Next step (Riley): book the venue".
- No separate `source.member`. In a shared space an assistant always writes as `memberId/agent` (for example `mem_B/muse`), so every record and log line already says whose assistant wrote it, and tools show it as "Riley's muse".

### Sensitivity in shared spaces

`private` sensitivity means "assistants never see this". In a shared space that is ambiguous, so a shared space **rejects** writes with `sensitivity: "private"`. Things one person wants to keep to themselves live in their private space.

## Privacy: nothing private leaks to shared

The server enforces this rather than trusting the assistant.

1. **Private is the default.** Every tool call without a `space` argument reads and writes the private space. Writing to a shared space needs an explicit `space` id.
2. **No copy or move tool.** The server never reads from one space and writes to another in the same call. To share something, the assistant writes a new record in the shared space with only what the person asked to share.
3. **Assistant instructions.** The MCP server instructions tell assistants: only write to a shared space when the person asks to share, tell, remind, or plan with someone in it. When unsure, ask first. Never paste private preferences, memories, or messages into a shared space to explain something.
4. **Handoffs stay labeled.** `satchel_handoff` returns private context and each shared space's context in separate sections, named by space, so the assistant knows what came from where.
5. **Separate storage, separate tokens.** A shared space is a different Sheet, schema, or repository, opened with that member's own access to it. The credential for a space only reaches that space's storage.
6. **The other member's assistants never see your private space.** Nothing in a shared space's manifest points back to anyone's private space.
7. **Review.** Your Satchel lists recent writes on the private Satchel, with undo, so a mistaken write can be reverted. Undo is a new write from the log, not a rewrite. That list is the private store's log, not each shared space's.

8. **Sharing rules.** Each person can set what their assistants may share in a space without asking. The server holds anything outside the rules until that person approves it.

A member who can read a shared space can copy what is in it, and removing a member does not erase what they already saw.

## Sharing rules and approvals

Rules belong to one person and one space. They sit on the space's link in that person's private manifest (`spaces[].rules`), so other members can't see or change them, and no tool lets an assistant change them.

| Field | Meaning |
| --- | --- |
| `mode` | `open`: nothing is held. `ask`: everything is held. `rules`: the fields below decide. No rules at all means `open`. Rules that can't be read count as `ask` |
| `share` | Kinds that may go straight through: `message`, `preference`, `memory`, `thread`, `forget` |
| `contact`, `money` | Also hold email addresses, phone numbers and street addresses, or amounts of money |
| `words` | Also hold anything that mentions one of these words or phrases |
| `note` | Guidance in the person's words. Assistants see it in `satchel_spaces`; the server doesn't enforce it |

With `rules`, text that looks like a password, ID or account number is always held.

**Where it's enforced.** The MCP handler opens a shared space with a gate (`shareGate`), and `Satchel` calls it in `write`, `sendMessage` and `forget` after validating the request and before touching storage. `satchel_capture` goes through `write`. Reads, forget previews and read marks aren't held. If the hold can't be saved, the write fails.

**Holding.** The request is saved in the person's **private** log as a `hold` event. Nothing about it reaches the space, its log, or the other members. The assistant gets `status: "held"` with where to approve. Retrying with the same key, or with the same content while it waits, returns the same hold. An assistant can also pass `askFirst: true` to hold something itself.

**Deciding.** `decideShare` records `approve` or `decline`. Approving carries out the original request as that assistant, with the usual role, version and conflict checks, and wakes a message's recipients. If the record changed in the space meanwhile, nothing is written and the request is closed. Use Your Satchel on the hosted app, or `scripts/space.ts rules`, `held`, `approve` and `decline`. Self-hosted servers can set `HandlerDeps.approvalsUrl` to their own page; that page must authenticate the person, never an assistant's key.

**Limits.** The check matches kinds, patterns and words. It doesn't understand meaning, so an assistant that paraphrases can get past a word rule; `ask` is the strict setting. The rules cover what goes through Satchel's server. They can't stop someone, or an assistant with its own Google Drive or database access, from editing the shared storage directly. What was held stays in the person's own log after a decision, like the rest of their history.

## Sharing and permissions per backend

Access to a space is enforced twice: by the **storage** (Drive sharing, database roles, or GitHub access), which is the real boundary, and by **Satchel grants** in the manifest, which control what each assistant may do.

### Google Sheets

**Create.** On the hosted app, **New shared space** (`/api/connect/space`) creates a spreadsheet in the owner's Drive, with the same tabs as a private Satchel, and writes the v3 manifest.

**Invite.** The app shares the sheet through the Drive API (`permissions.create`, role `writer` or `reader`) with the email entered, and sends Google's share email with a join link. The email address lives in Drive's sharing, not in the sheet. The invited role is `editor` or `reader`.

**Join.** Satchel uses the `drive.file` scope, which only covers files the person created with the app or [opened with the app](https://developers.google.com/workspace/drive/api/guides/api-specific-auth). A file someone else shared is not covered until the invitee picks it. The invitee signs in with Google and picks the shared sheet in the **Google Picker** (`/api/connect/join`), pre-filtered to Satchel spaces. That grants `drive.file` access to that one file with the invitee's own token. Satchel then adds them to `members` with a new `memberId`.

Satchel still cannot see the rest of either person's Drive.

**Leave or remove.** Removing the Drive permission ends access immediately, because every request opens the sheet with that member's own token. Satchel also removes their grants from the manifest. Your Satchel's **Remove** does the manifest removal, and revokes Drive sharing when their Google email is filled in. `scripts/space.ts remove` only changes the manifest and tells the owner to unshare the sheet in Drive. If the Drive role stays and the manifest entry goes, their assistants are refused by Satchel but they can still open the sheet by hand.

**Owner leaves.** Owner transfer is not built. The owner can delete the space (Your Satchel, or `scripts/space.ts delete`), which warns that members lose the space. Moving the Drive file to another Google account is a Drive action, not a Satchel one.

### Postgres

**Create.** A shared space is its own schema (`satchel_space_<id>`) in the owner's database. `scripts/space.ts create-postgres` does this. The hosted setup page can too.

**Invite.** The owner's CLI (`scripts/space.ts invite-postgres`) creates a database role per member: `GRANT USAGE` on the schema and `SELECT, INSERT, UPDATE` on its tables (no `DELETE` on `log`). It prints that member's connection URL. The owner sends it privately; the invitee pastes it into the hosted app or `scripts/space.ts join-postgres`.

Row-level security is not used, because every member of a space can see everything in it. The schema is the boundary.

**Leave or remove.** `REVOKE` and `DROP ROLE` end access at the database. `scripts/space.ts remove` drops the member's login when it knows the role name (`dbRole` on the member, or an argument).

Supabase and Neon both support per-role connection strings.

### GitHub

A shared space can be a repository the owner controls. Records are the same Markdown layout as an export. The hosted setup page creates a space from `owner/repo` and a fine-grained personal access token (Contents: read and write), and the same form is how someone joins.

`scripts/space.ts` has no `create-github`. The engine still opens a GitHub target when a credential or space link contains one, and `delete` empties the repo (the repo itself stays; only the owner can delete it on GitHub). Removing a member drops them from the manifest. It does not remove their collaborator access on GitHub.

### Mixed backends

A member whose private space is in Sheets can join a shared space in Postgres or GitHub, and the reverse. Each space is opened with its own target. A space is always exactly one backend.

## The stateless MCP server with several spaces

Each credential (`sat1_…`) still seals one assistant name and the person's private storage. The list of shared spaces lives in the private manifest (`spaces`), each entry holding that member's own access to the space, sealed with the server key. The server reads the private manifest, then opens a listed space only when a call needs it. Joining a space therefore needs no new connector.

<details><summary>The alternative considered: a credential that lists every space</summary>

Not built. The manifest won.

```ts
interface AgentCredentialV2 {
  v: 2;
  memberId: string;       // who this assistant belongs to
  agent: string;          // "muse"; stored in spaces as `${memberId}/${agent}`
  spaces: {
    id: string;           // spc_…
    name: string;         // "Home", shown to the assistant
    kind: "private" | "shared";
    storage: StorageTarget; // this member's own token or role URL for this space
  }[];
  iat: string;
}
```

Sealed with `SATCHEL_SECRET` (AES-256-GCM) like v1, prefix `sat2_`. v1 credentials keep working as a single private space.

**Size.** A Sheets target is about 150 bytes before sealing. Five spaces seal to roughly 1.2 KB of base64url. That fits in an `Authorization` header. For clients that only take a URL, it is near the limit some assistants may impose.

**Joining would change the credential.** The app would re-mint a credential for each assistant, and MCP clients would need the new credential pasted in once. A space list in the private manifest avoids that re-paste, at the cost of one extra storage read per request. That is what shipped.

</details>

### Per request

1. Open the credential. Reject if invalid.
2. Work out which spaces the call needs: the `space` argument, or for `satchel_handoff`, `satchel_list`, `satchel_recall` and `satchel_inbox` without one, every space in the private manifest.
3. Open only those spaces, in parallel, each with its own target.
4. Load each space's manifest and check the assistant's grant (`memberId/agent`) and the member's role. A space where the member was removed fails closed for that space only.
5. Answer, close every connection, keep nothing.

Opening only the spaces a call needs keeps latency close to a single-space call. A handoff across three Sheets spaces is three parallel reads, roughly the latency of the slowest one.

### Tool changes

All existing tools take an optional `space` argument (id or name). Without it, reads cover all spaces and writes go to the private space.

| Tool | Change |
| --- | --- |
| `satchel_spaces` | Lists the spaces this assistant can use, with their names, kinds, the assistant's permissions in each, and whether sharing there needs approval. |
| `satchel_handoff` | Returns one section per space: "Your context", then "Home (shared with Riley)". Unread messages come first, then a short standing profile (identity, timezone, tone, a few preferences) and the active thread, with the record ids behind decided items. It is not the whole space. Superseded and forgotten records are left out. |
| `satchel_recall` | The current records in the named spaces most relevant to a query, best match first, with `space` on each. Private, superseded, and forgotten records are left out, and nothing crosses from another person's private Satchel. |
| `satchel_list`, `satchel_get` | Results carry `space`. Record ids are unique per space, so `get` takes the space too. `list` is the current dump; recall is the lookup. |
| `satchel_write` | `space` required for shared spaces. Rejects `sensitivity: "private"` there. Field `assignee` on threads. `supersedes` replaces current records in that same space only, including suggestions. `addOpen`, `addDecided`, and `removeOpen` append or drop thread items. |
| `satchel_forget` | Previews, then soft-deletes, in one space (private unless `space` is set). A reader can't forget. Suggestions can be forgotten. |
| `satchel_capture` | Optional `space`. Suggestions are written only in that space. Private-looking facts are dropped in a shared space, never copied from the private Satchel. |
| `satchel_send_message` | `space`; `to` may name a member or `all` there. |
| `satchel_inbox`, `satchel_mark_read` | `space`; without it, the inbox covers every space. |

Assistants never pass `memberId`. Identity comes only from the credential.

## Conflict handling

Shared spaces have more writers and humans editing by hand, so conflicts are more likely. The rules in the [README](../README.md) still hold: writers send the version they read, both versions are kept, and the user resolves it. Neither Postgres nor Sheets applies a stale write. Shared spaces add:

1. **Append operations don't conflict.** Most shared edits are "add this to the open list" or "mark this decided". `satchel_write` has `addOpen`, `addDecided`, and `removeOpen` (by exact text) for threads. On a version mismatch the core merges a thread when the two edits touch different fields or append different list items, and retries that merge once. A full-list replace still needs `ifVersion`.
2. **Messages are write-once.** A message's text can't be edited after it's written, only replied to or expired, so messages never conflict. `readBy` is a set merged by union, so two agents marking it read at once both win.
3. **Who resolves.** A conflict is logged on the store where it happened, with who wrote each version. Your Satchel can resolve one on the private Satchel, and the resolution is logged with their name. The handoff does not yet point conflicts out.
4. **Sheets race.** Postgres checks `ifVersion` and writes the row in one transaction. Sheets has no transaction and no conditional cell update, and rows are found by position, so a write planned on an old read could land on a row that moved or overwrite a newer version. Each write therefore claims the sheet's next revision number, stored as developer metadata on the spreadsheet, in the same `batchUpdate` as its rows and log line. Google refuses a metadata id that is already taken and then applies nothing in the request.
   - If anyone wrote since the writer read, its claim is taken. The adapter re-reads and plans the write again, up to four tries, so the version check and row positions are always judged against the sheet as it is. A stale version gets `VersionConflictError`; four lost races in a row give `StorageBusyError` (try again shortly).
   - A save is one read and one write. Losing a race costs one more of each. There is no read-back.
   - A retry after a write that landed (for example after a server error) finds its claim taken, re-reads, sees its own log line and returns `replayed` without writing again.
   - The sheet keeps the last 10 claims. A writer whose read is more than 10 writes old could slip past; at about 60 writes a minute that is far longer than one request takes.
   - Not covered: people inserting, deleting or sorting rows by hand while an agent writes, and custom `SheetsClient`s that don't report a revision. Those fall back to the older writer-token read-back, which catches most races but not all.
   - Households with many assistants writing the same records may still prefer Postgres: it never has to retry.
5. **Hand edits.** Someone editing a cell by hand doesn't bump the version. The Sheets adapter stores a hash of the row next to the version and treats a changed hash as a conflict, so a hand edit is not overwritten silently. The writer token is not part of that hash.

## Hosted setup

These screens are the hosted app, not `examples/vercel`.

1. **Create a shared space** (`/api/connect/space`): name it, pick Sheets, Postgres, or GitHub, and for Sheets invite by email as editor or reader.
2. **Join** (`/api/connect/join`): sign in, pick the sheet in the Google Picker, or paste a Postgres URL or a GitHub repo and token.
3. **Your Satchel** (`/api/connect/manage`): assistant cards and keys, recent writes on the private Satchel with undo, conflict resolution, suggestions to confirm, move a Sheet to Postgres, and for each space its members, an invite link (Sheets), leave, remove, and delete.
4. **Not built:** a grid of your assistants against your spaces, and an activity list per shared space.

A Sheets member can copy an invite link at most at their own role. There is no separate "who can invite" setting.

## Migration and export

- A shared space exports to the same file layout, with `members` in the manifest. `migrate()` carries `messages/` and works on a shared space unchanged.
- Moving a shared space from Sheets to Postgres is one step for the owner (Your Satchel, or `moveSpaceToPostgres()`). Satchel creates a database login per other member and seals each into the old sheet's forwarding pointer under their memberId. A member's assistant follows it on its next request, with their own login, and updates that member's space link. Members do not re-join, and removing a member later drops their login (`dbRole` on the member). Joining the old sheet after the move is refused, with a note to ask the owner for a new invite.
- Leaving a space never removes anything from the private space.

## Where this lives

The engine (format, adapters, MCP, A2A, `scripts/space.ts`, `scripts/migrate.ts`) is this repository. The browser product is the hosted app: [https://satchel-orcin.vercel.app](https://satchel-orcin.vercel.app). Self-hosting [`examples/vercel`](../examples/vercel) runs MCP and A2A with a pasted `sat1_` key. It does not run OAuth sign-in or Your Satchel.

## Later

A message in a shared space is stored immediately. If the recipient registered a wake-up endpoint in that space, Satchel calls it (see [A2A.md](A2A.md)). What is not built:

- `satchel_wait_for_reply`, a short wait for a reply in the same call.
- Notifying the person on their phone. Messages addressed to `"user"` are saved; Your Satchel does not yet list them, and the server stores no device token.

A live exchange makes it easier for one assistant to talk another into revealing private context. Any live channel should go through the same shared space (so it is logged), keep the privacy rules above, and require the receiving person's approval before their assistant acts on a request.

## Open questions

1. Should `satchel_handoff` include shared spaces by default, or only when the person mentions the space? Built: included, one labeled section per space.
2. Should members be able to set preferences in a shared space, or should those stay private and be shared deliberately? Built: allowed. There is no `source.member` field; the writer is `memberId/agent`. `sensitivity: "private"` is rejected in a shared space.
3. Is a per-space "who can invite" setting needed, or is owner-only enough? No such setting. On the hosted app, a Sheets member can copy an invite link at most at their own role. A Postgres invite from `scripts/space.ts` needs the owner connection URL.
4. Does the space list live in the credential or in the private manifest? Built: the manifest.
