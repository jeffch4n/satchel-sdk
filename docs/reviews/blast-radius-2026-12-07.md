# Blast radius of merged PRs (2026-12-07)

Review of every PR merged into `jeffch4n/satchel-sdk` through `008212c` (PR #7). The private server pins this package by git commit. It is treated as a consumer of the exported surface only. This PR also fixes one confirmed bug. Nothing here was published to npm or tagged.

**Proven** means a command in [Verification](#verification) printed the result. **Unproven** means that case was not executed.

## Merged PRs

| PR | Merge | Commit | What landed |
| --- | --- | --- | --- |
| #1 | 2026-12-05 | `daa4cf8` | Public links and the A2A extension URI |
| #2 | 2026-12-05 | `85277c9` | Owner can delete a shared space for everyone |
| #3 | 2026-12-06 | `44a8f31` | Refuse private database addresses; storage errors name a category |
| #4 | 2026-12-06 | `9c18f0f` | Wake agents when a message is written straight into storage |
| #5 | 2026-12-07 | `2679803` | 0.2.0 bump, CHANGELOG, tag-triggered npm publish |
| #6 | 2026-12-07 | `1118310` | Docs split between this SDK and the hosted app |
| #7 | 2026-12-07 | `008212c` | Sheets writer-token read-back, `VersionConflictError` |

`git ls-remote --tags origin` is empty. `npm view @jeffch4n/satchel-sdk` is 404.

## Per PR

### #1 Links

Safety fact, proven: the diff is four lines across `README.md`, `examples/vercel/package.json`, and `src/a2a/model.ts`. `SATCHEL_EXTENSION` is `https://github.com/jeffch4n/satchel-sdk/blob/main/docs/A2A.md`. No adapter, schema, or error class changed.

### #2 Delete a space

Safety fact, proven: `deleteShared` requires the caller to be the owner, clears members and grants, and sets `space.deletedAt` (`src/core/satchel.ts`). The next open drops the link (`src/server/handler.ts`). Postgres removal drops the schema and `satchel_m_*` roles. The suite that passed includes the owner-only delete test and the real-Postgres delete test.

### #3 Private database addresses

Safety fact, proven: the hosted path passes `publicOnly: !allowPrivateDatabases(env)`, and `allowPrivateDatabases` is false unless `SATCHEL_ALLOW_PRIVATE_DATABASES` is `1` or `true` (`src/server/handler.ts`). `test/network.test.ts` is in the 202 passing tests. Self-host scripts stay on the opt-out.

### #4 Storage wakes

Safety fact for a single owner login, proven after the fix in this PR: a Drive 4xx other than 429 still becomes `ChangeFeedUnavailableError` and, when the store has no healthy watch, is stored for a day so it is not retried on every request (`src/adapters/sheets.ts:1062`, `src/server/watch.ts:121`).

That was not safe for a shared space. See [Fixed in this PR](#fixed-in-this-pr). `handleStorageHook` treats a notification as stale when `manifest.watch.id` is no longer the hook id (`src/server/watch.ts:236`). Replacing that id, or stopping the Drive channel, drops wakes for messages written straight into storage. Satchel's own `sendMessage` still wakes inline.

### #5 Release 0.2.0

Safety fact, proven for the bytes that would be published: `files` is `dist`, `README.md`, and `LICENSE` (`package.json:16`). `npm pack --dry-run` lists 84 files. None are `.env`, tests, `src/`, or `.github/`. All 27 source maps lack `sourcesContent`. `id-token: write` is set (`release.yml:10`), which is the permission npm provenance requires.

Safety fact, proven for the documented tag: the workflow's awk, run locally, prints the `## 0.2.0` section. `package.json` version is `0.2.0`.

Unproven: an actual `npm publish --provenance` against the registry. No tag has been pushed, so the workflow has not run. Whether the `NPM_TOKEN` secret exists is unproven and was not inspected.

### #6 Docs

Safety fact, proven: the README library snippet and the self-hosting GitHub snippet typecheck against the packed tarball, and so does `examples/vercel` (`depsFromEnv`, `handleMcpRequest`, `handleA2ARequest`, `handleStorageHook`, `handleAgentCard`, `lazyHandler`). `migrate(from, to)` and `PostgresAdapter({ connection })` match the snippet.

The install lines `npm install @jeffch4n/satchel-sdk` and `github:jeffch4n/satchel-sdk#v0.2.0` do not resolve today. See risks.

### #7 Sheets read-back

Safety fact, proven: two overlapping writers of the same row produce one `VersionConflictError` (the class exported from `src/core/adapter.ts:15`, same object Postgres throws) and the winner's body stays. A retry of the loser's key conflicts again. A consumer script imported that class from the packed package and printed the same outcome. Postgres does the check inside the write transaction; the same script's two Postgres writers also kept one body.

The window after a successful read-back is intentional and tested: if the other write lands after the first writer has already read its own token, both calls succeed (`src/adapters/sheets.ts:335`). Message rows are 23 columns and the read range is `A2:Z` (`src/adapters/sheets.ts:1116`), so `writer_token` is inside the range (proven by counting `HEADERS`).

## Confirmed risks

| Risk | Where | Likelihood | Cost | State |
| --- | --- | --- | --- | --- |
| A shared-space login that cannot create the trigger, or a refused Drive renewal, replaced `watch.id` and stopped a live Drive channel. Later notifications are stale. | `src/server/watch.ts:120` (fix), previously the catch that always stored `unavailable` | High on a shared store once renewal is due (Drive ~12h, Postgres 30d). Cold start is also high if the member's login runs first | Wakes for rows written outside Satchel stop. Satchel's own sends still wake | Fixed here. Tests failed before the patch and pass after |
| CI assertion `not.toContain("rt")` matches those two letters inside the sealed hook. One full `npm test` run failed on it | `test/watch.test.ts:97` | About one run in twenty | Red CI, and the release workflow runs the same tests before publish | Fixed here. The fixture token is `refresh-token-must-stay-sealed` |
| Install commands in the README 404. npm has no `@jeffch4n/satchel-sdk`. Origin has no tags, so `#v0.2.0` does not resolve | `README.md:35` and `:41` | Certain for a reader who runs them today | They cannot install from the registry or that tag. A git commit pin still can | Open. Publishing and tagging were out of scope |
| `npm publish` runs before the changelog check, and the tag is not compared to `package.json` version. The trigger glob is `v*` | `release.yml:6`, `release.yml:45`, `release.yml:56` | Low for tag `v0.2.0` (the section exists). Higher for `v0.2.1`, `v1`, or `vanilla`, all of which match `v*` | A first publish of whatever version is in `package.json` can succeed, then the job fails and no GitHub release is created. The version cannot be republished | Open |
| A Drive 4xx on a store that has no healthy watch is still stored for a day (`blocksStore` stays true) | `src/adapters/sheets.ts:1062`, `src/server/watch.ts:121` | Medium if the first caller is a member whose token cannot watch the owner's file. The Google status for that token is unproven | The owner cannot start the channel for a day. Keeps the #4 behavior when Drive is off for everyone | Open, on purpose, so a project with Drive disabled is not retried every request |
| While a healthy watch is due for renewal, a login that cannot start it now returns without moving the timestamp, so every later request tries again until a login that can succeeds | `src/server/watch.ts:120` | High during that window on a shared store | Extra failed Drive `files.watch` or `CREATE FUNCTION` calls. The existing channel stays | Accepted tradeoff of the fix |
| `PostgresAdapter.init()` as a member login is `42501 permission denied for database`. `CREATE SCHEMA` needs a privilege members are not given. `get` on the same login returned the row | `src/adapters/postgres.ts:140`, grants at `src/server/spaces.ts:223` | Low. MCP handling and `join-postgres` do not call `init`. `create-postgres` calls it as the owner | That call throws. Reads and writes through the grants still work | Open. Granting members `CREATE` would widen the schema boundary |
| Sheets can still lose an update that arrives after the other writer has read its token back. Deletes can hit a shifted row index | `src/adapters/sheets.ts:335` | Low. It is one read-back round trip, and only if the second writer sampled the old version first | Both calls return success and the first body is gone. Both versions are not kept in that window | Accepted. The test expects it. Postgres has no such window (proven) |
| `GoogleSheetsClient.write` updates only the cells it sends. `FakeSheetsClient` replaces the whole row. A shorter rollback row could leave a stale `writer_token` on the real API | `src/adapters/sheets.ts:1190` | Low. Rollback writes the previous row only when this attempt still owns the token | Stale token on the previous body. The next successful write overwrites it. User-visible loss was not shown | Unproven against live Google. Not changed |
| The class comment says Postgres 13+. The trigger uses `EXECUTE FUNCTION`, which is Postgres 14 syntax | `src/adapters/postgres.ts:115` | Low. Supabase and Neon are newer. CI and this run are 16 | Watch start on 13 throws a syntax error and `keepWatching` logs it. Reads and writes do not use that statement | Unproven on 13. Not changed |

## Cleared

- Public exports since `c138ef0` (`src/index.ts`) only add `network.js` and `watch.js`. `VersionConflictError` was not renamed.
- Packed tarball has no secret file and source maps do not embed sources. `credentials.js` in the tarball is the sealer, not a credential.
- `release.yml:10` sets `id-token: write` next to `npm publish --provenance`. Attestation success is unproven.
- Tag `v0.2.0` selects the changelog section. Tag `0.2.0` (no `v`) does not match the workflow.
- Sheet headers fit in `A2:Z`: manifest 3, preference 17, memory 18, thread 21, message 23, log 9.
- README and self-hosting snippets, and `examples/vercel`, typecheck against the packed package.
- Two Postgres writers: one `VersionConflictError`, stored body is the winner, version 2.
- Dropping `search_vector` and calling recall adds the column back (`ADD COLUMN IF NOT EXISTS`) and the row is still found.
- A member login with the grants from `createPostgresMember` can `get` the row. It cannot `init`.
- Private-address tests and the Postgres delete-space test passed in the same `npm test` run.
- `npm test` on this tree: 9 files, 202 tests, Postgres `server_version` 16.16. That is major 16, the same major as the CI image `postgres:16`. It is the Ubuntu package, not that Docker image (unproven to be byte-identical).

## Fixed in this PR

`ensureWatch` no longer stores a failure when a healthy watch is already in the manifest, and a Postgres `42501` sets `ChangeFeedUnavailableError.blocksStore` to false so a member login does not write `watch.unavailable` before the owner has created the trigger.

Tests that failed on the old code:

- `test/watch.test.ts:167` refused renewal leaves the Drive channel and its id in place.
- `test/watch.test.ts:184` `blocksStore: false` does not write `watch`.
- `test/watch.test.ts:302` against Postgres 16, with a stand-in `net.http_post`: the member's `changeFeed.start` is `blocksStore === false`, the manifest stays unset, the owner's `ensureWatch` returns `started`, and a member call 31 days later does not change the trigger id.

`test/watch.test.ts:97` asserts the whole refresh-token string is absent from the hook URL.

## Verification

Postgres:

```
server_version
16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)
```

`DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/satchel_test npm test`

```
Test Files  9 passed (9)
Tests  202 passed (202)
```

`npm run typecheck` exited 0.

`npm pack --dry-run` (also the tarball that was installed):

```
name: @jeffch4n/satchel-sdk
version: 0.2.0
filename: jeffch4n-satchel-sdk-0.2.0.tgz
package size: 189.3 kB
total files: 84
shasum: ecb501377ad7a216320f6f8cc4455fe73b012323
```

Tarball entries matching `env`, `secret`, `pem`, or `.map` are source maps plus `dist/server/credentials.js` and its types. `sourcesContent` count: `maps=27 with_sourcesContent=0`.

`npm view @jeffch4n/satchel-sdk version` → `404 '@jeffch4n/satchel-sdk@*' is not in this registry.` `git ls-remote --tags origin` printed no tags.

Consumer of the packed package (`node prove.mjs` in a project that installed the tarball):

```
IMPORT {
  VersionConflictError: 'VersionConflictError',
  ChangeFeedUnavailableError: true,
  privilege: false
}
SHEET_COLUMNS manifest:3 preference:17 memory:18 thread:21 message:23 log:9
SHEETS_TWO_WRITER {
  loser: 'VersionConflictError expected=1 current=$300',
  winner: 'written $300',
  stored: '$300'
}
POSTGRES_TWO_WRITER {
  a: 'VersionConflictError expected=1 current=$300',
  b: 'written $300 replayed=false',
  stored: '$300',
  version: 2
}
POSTGRES_ADD_COLUMN { recall: [ 'Budget' ], search_vector: 1 }
MEMBER_LOGIN {
  init: '42501 permission denied for database satchel_test',
  read: '$300'
}
```

Docs and `examples/vercel` typecheck with the repo's `tsc` against that install: both exited 0.

Changelog awk from `release.yml`, and the `v*` glob:

```
-- tag v0.2.0 notes head --
## 0.2.0 - 2026-12-07

### Added
-- tag v0.2.1 notes bytes --
0
-- package version --
0.2.0
glob v* v0.2.0 True
glob v* v0.2.0-rc.1 True
glob v* v1 True
glob v* vanilla True
glob v* 0.2.0 False
glob v* verify True
```

The glob lines are Python `fnmatch`, the same pattern GitHub Actions uses for tag filters. A live Actions run of this workflow is unproven.

Sheets tests from the suite, verbose:

```
✓ read-back gives one interleaved writer VersionConflictError and keeps the winner
✓ lets the second writer win if their write lands after the first read-back
✓ conflicts a second create of the same id when the writes overlap
```
