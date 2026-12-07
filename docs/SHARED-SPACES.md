# Shared spaces

**Status:** built on `main`, except where [What's built](#whats-built) says otherwise. Builds on the [format spec](https://claude.ai/artifact/CNTECvBNqxEZTmRqjgViUi).

## What's built

| Piece | Status |
| --- | --- |
| Format v3: manifest `space`, `members`, `owner`, `spaces`; `thread.assignee`; member-addressed messages | Built |
| Several spaces per connector, through the space list in the private manifest (no new connector on join) | Built |
| Tools: `satchel_spaces`, and `space` on every tool; privacy rules enforced by the server | Built |
| Google Sheets: create a space and invite by email (`/api/connect/space`), join through the Google Picker (`/api/connect/join`) | Built; needs the Drive API enabled and `GOOGLE_API_KEY` / `GOOGLE_APP_ID` |
| Postgres: create, invite with a login per member, join, remove (`scripts/space.ts`) | Built |
| Leave a space, remove a member | Built in `scripts/space.ts`. For a Sheets space, removing someone's Drive sharing is still a manual step in Google Drive |
| Delete a space (owner only) | Built: Your Satchel page and `scripts/space.ts delete`. Members and grants are removed and the manifest is marked `space.deletedAt`; members' links drop on their next visit. Storage: Sheet to Drive trash, Postgres schema and member logins dropped, GitHub repo emptied |
| Setup app screens (activity, per-space permissions grid, undo) | Not built; the app doesn't exist yet |
| Append operations on threads (`addOpen`, `addDecided`, `removeOpen`) | Built. They merge into the lists on that write. A version mismatch is still a conflict, with one auto-merge attempt when a thread's edits don't overlap. There is no three-try retry loop |
| Hand-edit hashes | Built. The sheet stores a hash of the human-editable cells, and a changed hash blocks the next agent write |
| Sheets read-back after a version-checked write | Built. A write that loses the read-back is not applied. The window Sheets cannot close is in [Conflict handling](#conflict-handling). Postgres has no such window |
| Owner transfer | Not built |
| A2A wake-ups in a shared space, using endpoints in the space's own manifest | Built (see [A2A.md](A2A.md)) |

## The idea

Jeff wants his Muse to be able to work with his wife's Muse. (Examples below call her Alex as a placeholder.) Satchel does that without the agents ever talking directly: each person keeps their own **private Satchel**, and the two of them also share a **shared space**, a second Satchel that both of their agents can connect to. Agents "talk" by leaving things there for each other: a message ("Ask Jeff whether Saturday works"), a task in a shared thread ("Book the pediatrician, owner: Alex"), or a household preference ("No peanuts in the house").

A person can belong to several spaces (household, a trip with friends, a parent's care plan). Each space is its own store, owned by whoever created it, and works exactly like a private Satchel: same records, same rules, same export.

Everything below keeps the project's constraints: users own their storage, there is no local-disk backend, the MCP server is a stateless serverless function, and the server we host stores no context.

## Goals

1. Two or more people's agents can read and write one shared body of context.
2. Nothing in a private Satchel ever reaches a shared space unless the user asks for it in the moment.
3. Each member can leave, or be removed, without anyone else's data being touched.
4. Agents keep one connector each. Adding a space doesn't mean re-adding Satchel to every agent.
5. Works on both backends: Google Sheets for beginners, Postgres for advanced users. A space can be migrated like any Satchel.

Not goals for v1: live chat between agents (see the last section), spaces that mix backends per member, and public spaces.

## Concepts

| Term | Meaning |
| --- | --- |
| **Space** | One Satchel store: a Google Sheet or a Postgres schema. Every user has one `private` space. Any others are `shared`. |
| **Owner** | The member whose Drive or database holds the space. They pay for it, can delete it, and can remove members. |
| **Member** | A person in a shared space. Has a stable random `memberId` (e.g. `mem_01J…`) and a display name. No email is stored in the space. |
| **Agent** | One of a member's assistants. Inside a space it is always named `memberId/agent`, so Jeff's `muse` and Alex's `muse` are different writers. |
| **Role** | `owner`, `editor` (agents may write) or `reader` (agents may only read). Set per member. |

## Data model changes

The record types and rules from the format spec stay as they are, including the `message` type behind the agent inbox (format 2). Format version goes from 2 to 3 with these additions.

### Manifest

```jsonc
{
  "format": "satchel",
  "formatVersion": 3,
  "space": { "id": "spc_01J…", "name": "Home", "kind": "shared" },  // kind: "private" | "shared"
  "members": [
    { "memberId": "mem_A", "name": "Jeff", "role": "owner",  "joinedAt": "…" },
    { "memberId": "mem_B", "name": "Alex",  "role": "editor", "joinedAt": "…" }
  ],
  "grants": [
    { "agent": "mem_A/muse", "read": ["preference", "thread", "message"], "write": ["thread", "message"] },
    { "agent": "mem_B/muse", "read": ["preference", "thread", "message"], "write": ["thread", "message"] }
  ]
}
```

A version 1 or 2 manifest reads as a private space with one implicit owner, so existing Satchels keep working unchanged.

By default every agent of a member gets what the member's role allows, so an assistant connected later works in the member's spaces without another step. An explicit grant for `memberId/agent` narrows that agent further. An agent's access can never exceed its member's role, and a removed member's agents are refused even if a stale grant is left behind.

### Messages between members

Notes between people's agents use the existing `message` record type (the agent inbox, already on `main`: `to`, `readBy`, `replyTo`, `threadId`, `expiresAt`, write-once text). A shared space only widens who `to` can name:

| `to` in a shared space | Reaches |
| --- | --- |
| `mem_B/muse` | One agent of one member |
| `mem_B` | Every agent of that member, each with its own read state |
| `all` | Every agent of every member |

`readBy` holds full writer names (`mem_B/muse`). Read state counts per member: once any of a member's agents has read a message, that member has, and once every member it was for has read it (for `all`, every member but the sender), it is deleted from the space's storage. The log keeps the last copy, so replies still work. Unread messages still expire. Messages are deliberately small. Anything longer-lived belongs in a thread or a preference.

### Additions to existing types

- `thread.assignee`: optional `memberId` for who owns the next step. Handoffs say "Next step (Alex): book the pediatrician".
- No separate `source.member`: in a shared space an agent always writes as `memberId/agent` (for example `mem_B/muse`), so every record and log line already says whose agent wrote it, and tools show it as "Alex's muse".

### Sensitivity in shared spaces

`private` sensitivity means "agents never see this". In a shared space that is confusing (private from whom?), so a shared space **rejects** writes with `sensitivity: "private"`. Things one person wants to keep to themselves live in their private space.

## Privacy: nothing private leaks to shared

This is the most important rule, and the server enforces it rather than trusting the agent.

1. **Private is the default.** Every tool call without a `space` argument reads and writes the private space. Writing to a shared space needs an explicit `space` id.
2. **No copy or move tool.** The server never reads from one space and writes to another in the same call. To share something, the agent writes a new record in the shared space with only what the user asked to share. There is no "share this record" button an agent can press on its own.
3. **Agent instructions.** The MCP server instructions tell agents: only write to a shared space when the user asks to share, tell, remind or plan with someone in it. When unsure, ask the user first. Never paste private preferences, memories or messages into a shared space to explain something.
4. **Handoffs stay labeled.** `satchel_handoff` returns private context and each shared space's context in separate sections, named by space, so the agent always knows what came from where and the user can see it.
5. **Separate storage, separate tokens.** A shared space is a different Sheet or schema, opened with that member's own token for it. A bug in one space's code path cannot read another space, because the credential for a space only reaches that space's storage.
6. **The other member's agents never see your private space.** Nothing in a shared space's manifest points back to anyone's private space.
7. **Review in the app.** The setup app shows recent writes to each shared space per agent, with undo, so a mistaken share can be found and reverted (the log keeps the history, so "undo" is a new write, not a rewrite).

Limits worth being honest about: a member who can read a shared space can copy what's in it, and removing a member doesn't erase what they already saw. The app says so when inviting.

## Sharing and permissions per backend

Access to a space is enforced twice: by the **storage** (Drive sharing, database roles), which is the real boundary, and by **Satchel grants** in the manifest, which control what each agent may do.

### Google Sheets (beginners)

**Create.** Jeff taps "New shared space" in the app. Satchel creates a new spreadsheet in Jeff's Drive with the same tabs as a private Satchel plus `Members` (the `Messages` tab is already standard), and writes the v3 manifest.

**Invite.** The app shares the sheet through the Drive API (`permissions.create`, role `writer`) with the email Jeff enters, and sends Google's standard share email with a link to the app. The email address lives in Drive's sharing, not in the sheet.

**Join.** Satchel uses the `drive.file` scope, which only covers files the user created with the app or [opened with the app](https://developers.google.com/workspace/drive/api/guides/api-specific-auth). A file someone else shared isn't covered until the invitee picks it. So Alex, in the app, signs in with Google and picks the shared sheet in the **Google Picker** (shown pre-filtered to Satchel spaces). That grants Satchel `drive.file` access to that one file with Alex's own token. Satchel then adds Alex to `members` with a new `memberId`.

This keeps the narrow scope: Satchel still can't see anything else in either person's Drive.

**Leave or remove.** Removing Alex's Drive permission ends access immediately, because every request opens the sheet with Alex's own token. Satchel also removes Alex's grants from the manifest. If Jeff leaves the Drive role in place but removes the manifest entry, Alex's agents are refused by Satchel but Alex can still open the sheet by hand; the app makes "Remove member" do both.

**Owner leaves.** The owner can transfer the space by making another member the Drive owner (Google supports ownership transfer between consumer accounts as a pending request the recipient accepts), or export and delete it. Members keep nothing when the owner deletes the sheet, which the app warns about.

### Postgres (advanced)

**Create.** A shared space is its own schema (`satchel_space_<id>`) in the owner's database, created by `init()` like today.

**Invite.** The owner's app or CLI creates a database role per member: `GRANT USAGE` on the schema and `SELECT, INSERT, UPDATE` on its tables (no `DELETE` on `log`). It produces an invite containing the member's own connection URL. The owner sends it however they like; the invitee pastes it into their app or `mint` script.

Row-level security is not needed in v1 because every member of a space can see everything in it; the schema is the boundary.

**Leave or remove.** `REVOKE` and `DROP ROLE` ends access at the database, independent of Satchel.

Supabase and Neon both support per-role connection strings, so this works on the hosts users already use.

### Mixed backends

A member whose private space is in Sheets can join a shared space in Postgres and vice versa. Each space is opened with its own target, so the backends don't have to match. A space is always in exactly one backend.

## The stateless MCP server with several spaces

Each credential (`sat1_…`) still seals one agent name and the user's private storage. The list of shared spaces lives in the private manifest (`spaces`), each entry holding that member's own access to the space, sealed with the server key. The server reads the private manifest, then opens a listed space only when a call needs it. Joining a space therefore needs no new connector. This was the open question below; the manifest won.

<details><summary>The alternative considered: a credential that lists every space</summary>

```ts
interface AgentCredentialV2 {
  v: 2;
  memberId: string;       // who this agent belongs to
  agent: string;          // "muse"; stored in spaces as `${memberId}/${agent}`
  spaces: {
    id: string;           // spc_…
    name: string;         // "Home", shown to the agent
    kind: "private" | "shared";
    storage: StorageTarget; // this member's own token or role URL for this space
  }[];
  iat: string;
}
```

Sealed with `SATCHEL_SECRET` (AES-256-GCM) like v1, prefix `sat2_`. v1 credentials keep working as a single private space.

**Size.** A Sheets target is about 150 bytes before sealing. Five spaces seal to roughly 1.2 KB of base64url. That fits in an `Authorization` header with room to spare. For clients that only take a URL, it is near the limit some agents may impose, so the app warns past five spaces in URL-only mode.

**Joining a space changes the credential.** When Alex joins a space, the app re-mints a credential for each of Alex's agents. MCP agents need the new credential pasted in once. To avoid that, the credential can instead carry a **space list pointer**: one extra row in the member's private space (`spaces` list in the manifest, holding only space ids and their storage targets, sealed with the server key). The server reads the private manifest first, then opens the listed spaces. Joining then needs no re-paste. This costs one extra storage read per request; recommended as the default once there's more than one space.

</details>

### Per request

1. Open the credential. Reject if invalid.
2. Work out which spaces the call needs: the `space` argument, or for `satchel_handoff`, `satchel_list`, `satchel_recall` and `satchel_inbox` without one, every space in the private manifest.
3. Open only those spaces, in parallel, each with its own target.
4. Load each space's manifest and check the agent's grant (`memberId/agent`) and the member's role. A space where the member was removed fails closed for that space only.
5. Answer, close every connection, keep nothing.

Opening only the spaces a call needs keeps latency close to today's for single-space calls. A handoff across three Sheets spaces is three parallel reads, roughly the latency of the slowest one.

### Tool changes

All existing tools gain an optional `space` argument (id or name). Without it, reads cover all spaces and writes go to the private space.

| Tool | Change |
| --- | --- |
| `satchel_spaces` | New. Lists the spaces this agent can use, with their names, kinds and the agent's permissions in each. |
| `satchel_handoff` | Returns one section per space: "Your context", then "Home (shared with Alex)". Unread messages come first, then a short standing profile (identity, timezone, tone, a few preferences) and the active thread, with the record ids behind decided items. It is not the whole space. Superseded and forgotten records are left out. |
| `satchel_recall` | The current records in the named spaces most relevant to a query, best match first, with `space` on each. Private, superseded, and forgotten records are left out, and nothing crosses from another person's private Satchel. |
| `satchel_list`, `satchel_get` | Results carry `space`. Record ids are unique per space, so `get` takes the space too. `list` is the current dump; recall is the lookup. |
| `satchel_write` | `space` required for shared spaces. Rejects `sensitivity: "private"` there. New field `assignee` (threads). `supersedes` replaces current records in that same space only, including suggestions. |
| `satchel_forget` | Previews, then soft-deletes, in one space (private unless `space` is set). A reader can't forget. Suggestions can be forgotten. |
| `satchel_capture` | Optional `space`. Suggestions are written only in that space. Private-looking facts are dropped in a shared space, never copied from the private Satchel. |
| `satchel_send_message` | Already built. Gains `space`; `to` may name a member or `all` there. |
| `satchel_inbox`, `satchel_mark_read` | Already built. Gain `space`; without it, the inbox covers every space. |

Agents never pass `memberId`. Identity comes only from the credential, as today.

## Conflict handling

Shared spaces have more writers and humans editing by hand, so conflicts are more likely. Writers still send the version they read, both versions are kept, and the user resolves it. Postgres does not apply a stale write. Sheets does not apply one it can see it lost; the window it cannot see is under Sheets vs Postgres below. Shared spaces add:

1. **Append operations don't replace the whole list.** Most shared edits are "add this to the open list" or "mark this decided". `satchel_write` takes `addOpen`, `addDecided`, `removeOpen` (by exact text) for threads and merges them into the version the writer read. They still send `ifVersion`. A mismatch is a conflict; disjoint thread edits get one auto-merge attempt. A full-list replace still needs `ifVersion` too.
2. **Messages are write-once.** A message's text can't be edited after it's written, only replied to or expired, so messages never conflict. `readBy` is a set merged by union, so two agents marking it read at once both win.
3. **Who resolves.** A conflict in a shared space shows for every member in the app with who wrote each version. Any editor can resolve it, and the resolution is logged with their name. The agents' handoff says "There is an unresolved change on Groceries; ask the user which is right" rather than picking.
4. **Sheets vs Postgres.** Postgres checks `ifVersion` and writes the row in one transaction, so a stale write is not applied. Sheets has no transaction and no conditional cell update: `batchUpdate` will not skip the rest of a batch when a value isn't what the writer expected, and a lock row would cost a write on every mutation against a limit of about 60 writes a minute per user. The adapter therefore stays at one write on the success path. It stamps a writer token (a nonce plus the idempotency key) on the row, writes the row and its log line together, and reads the row back.
   - If the token on the sheet is someone else's, the loser gets `VersionConflictError`, the same error Postgres raises, and the winner's row is left in place. The loser's log line is removed, so a retry of that key conflicts again instead of looking like a successful replay.
   - If the same idempotency key overlaps with itself, the earliest log line wins and the other attempt returns `replayed`, matching Postgres' unique key. A retry after a write that landed also returns `replayed` and does not write again.
   - The read-back does not close the race completely. If writer A reads its own token back and returns, and writer B (who already read the old version) then overwrites the row and reads its own token back, both calls succeed and A's row is gone. That window is one read-back round trip. Sheets cannot make it smaller without a conditional write.
   - Deletes are by row index. Two deletes of the same row can both see it gone. A delete racing an update can also remove whatever row now sits at that index. A lost update whose log line is still there (the process died before the read-back) conflicts on retry while the stored version is still the one it tried to write. If a third writer has since moved the version, that retry looks like a replay, because the sheet only keeps the latest token.
   - Households with many agents writing the same records should use Postgres.
5. **Hand edits.** Someone editing a cell by hand doesn't bump the version. The adapter stores a hash of the human-editable cells next to the version and treats a changed hash as a conflict, so the next agent write is kept for the user instead of overwriting the edit. The writer token is not part of that hash.

## Setup app flows

1. **Create a shared space:** name it, pick who to invite (email for Sheets; an invite link for Postgres).
2. **Join:** open the invite, sign in, pick the sheet in the Google Picker (or paste the connection URL), choose which of your agents may read and write there.
3. **Per-space agent permissions:** a grid of your agents against your spaces, read or read-and-write.
4. **Activity:** recent writes per space, by member and agent, with undo.
5. **Leave or remove:** one tap, which removes Drive or database access and the manifest grants together.

## Migration and export

- A shared space exports to the same file layout plus the `members` list in the manifest. `migrate()` already carries `messages/` and works on it unchanged.
- Moving a shared space from Sheets to Postgres is one step for the owner (manage page, or `moveSpaceToPostgres()`). Satchel creates a database login per other member and seals each into the old sheet's forwarding pointer under their memberId. A member's agent follows it on its next request, with their own login, and updates that member's space link. Members never re-join, and removing a member later drops their login (its name is kept as `dbRole` in the space's member list). Joining the old sheet after the move is refused with a note to ask the owner for a new invite.
- Leaving a space never removes anything from your private space.

## Build order

1. Format v3: manifest `space` and `members`, `assignee`, `source.member`, member-addressed messages. Conformance tests, v1 and v2 compatibility.
2. Credential v2 and multi-space request handling in `handler.ts`, with the space list in the private manifest.
3. Tool changes, including append operations and the privacy rules, with tests that a write without `space` never lands in a shared space and that a shared space rejects `private`.
4. Sheets sharing: create, invite via Drive API, join via Google Picker in the web connect flow (the app comes later).
5. Postgres invites: role-per-member script.
6. Demo: Jeff's Muse leaves a message in the household space; Alex's Muse picks it up in its next handoff and replies.

## Later: live agent-to-agent messaging

Shared spaces are asynchronous: Alex's Muse sees Jeff's message the next time it checks Satchel. That covers most household coordination. Real back-and-forth (Jeff's Muse asks Alex's Muse a question and waits for an answer) is a different thing, and is a later option:

- **What it needs:** a way to wake the other agent. Satchel can't push into Muse today; MCP servers only answer calls. It would need the agent platform to accept inbound messages (a webhook or an agent-to-agent protocol such as Google's A2A), or the other person's agent to poll.
- **What Satchel could add cheaply:** `satchel_wait_for_reply` that checks for a reply message within a short timeout, plus optional push notifications from the setup app ("Jeff's Muse left you a message") so Alex can open Muse and act. That needs a push token, which the hosted server would have to store, so it'd be opt-in and limited to a device token, never content.
- **Safety:** live agent-to-agent exchange makes it easier for one agent to talk the other into revealing private context. Any live channel should go through the same shared space (so it's logged and reviewable), keep the privacy rules above, and require the receiving user's approval before their agent acts on a request.

Recommendation: ship shared spaces first, watch whether people want faster replies, then decide based on what Muse and the other platforms support at that point.

## Open questions

1. Should `satchel_handoff` include shared spaces by default, or only when the user mentions the space? Built as proposed: included, one labeled section per space.
2. Should members be able to set their own preferences in a shared space ("Alex: no cilantro"), or should those stay private and be shared deliberately? Proposed: allowed, written as preferences with `source.member`.
3. Is a per-space "who can invite" setting needed in v1, or is owner-only enough? Proposed: owner-only.
4. Does the space list live in the credential or in the private manifest? Built: the manifest.
