# Satchel and A2A

Satchel speaks [A2A](https://a2a-protocol.org), the Agent2Agent protocol now run by the Linux Foundation, so that a message in Satchel can **wake** the agent it's for instead of waiting until the person next talks to it. It supports A2A **1.0** and, for agents that haven't upgraded, **0.3**.

Everything stays in the user's own storage. A2A tasks are Satchel messages, and push endpoints live in the user's manifest. The server is still one stateless serverless function and keeps nothing between requests.

## How a message reaches an agent

Satchel tries these in order:

1. **Wake it.** If the recipient registered a wake-up endpoint (A2A) or subscribed to events (MCP Events), Satchel calls it as soon as the message is saved. An assistant running the [wake script](#a-script-that-checks-muse) notices within about a minute.
2. **Its next scheduled check.** Agents that can run on a schedule call `satchel_inbox` (MCP) or `ListTasks` (A2A) every so often.
3. **Nudge the person.** If neither works and it's urgent, the sending agent asks the user to mention it to the recipient. The result of every send says which of these applies, so the sender knows what to tell the user.

## Discovery: the Agent Card

`GET /.well-known/agent-card.json` returns Satchel's public Agent Card (also at `/.well-known/agent.json` for older clients). It names no user and holds no secret. It declares:

- One JSON-RPC endpoint, `<SATCHEL_URL>/api/a2a`, for protocol versions 1.0 and 0.3. The card also carries the 0.3 fields (`url`, `protocolVersion`, `preferredTransport`, `security`).
- Bearer authentication: the agent's own Satchel credential (`sat1_…`), the same one it uses for MCP. Clients that can't set headers can use `/api/a2a/sat1_…`.
- `pushNotifications: true`, `streaming: false`.
- Three skills: `agent-inbox` (leave a message), `capture` (save suggested facts from a chunk of text), and `wake-up` (register a push endpoint). Replacing or forgetting facts, including those suggestions, is MCP (`satchel_write` with `supersedes`, and `satchel_forget`).

Set `SATCHEL_URL` in Vercel so the card shows the production URL.

## Sending a message over A2A

`SendMessage` (0.3: `message/send`) stores the message in the user's storage, wakes its recipients, and returns a **task**. The task id is the Satchel message id.

```json
{
  "jsonrpc": "2.0", "id": 1, "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "b6f4…", "role": "ROLE_USER",
      "parts": [{ "text": "Hotel B is booked, Apr 3 to 12" }],
      "metadata": { "satchel": { "to": "muse", "subject": "Hotel", "threadId": "01J…" } }
    }
  }
}
```

- **Recipient:** `metadata.satchel.to` (or `metadata.to`): an agent name, `"user"`, or `"*"` for every agent. The default is `"*"`.
- **Replies:** set `taskId` (or `referenceTaskIds[0]`) to the message you're answering. A follow-up on your own task goes to the same recipient again.
- **Retries:** the same `messageId` is never stored or delivered twice.
- **Content:** text parts, and data parts (kept as JSON). File parts get `ContentTypeNotSupportedError`; put long content in a thread and link it with `threadId`.
- `task.metadata.delivery` lists who was woken (`woken`), who will see it on their next check (`waiting`), any failures, and a one-line `note` for the user.

**Task states, from the sender's side:** `SUBMITTED` until a recipient reads it, `WORKING` once read, `COMPLETED` once someone replies (the reply is `status.message`, and `history` holds the conversation). Messages can't be unsent, so `CancelTask` answers `TaskNotCancelableError`.

Also supported: `GetTask`, `ListTasks` (filters by `contextId`, `status`, `statusTimestampAfter`; cursor pagination) and the push config methods below. `SendStreamingMessage` and `SubscribeToTask` answer `UnsupportedOperationError`: a serverless function can't hold a stream open, and push covers the same need. A task's `contextId` is its thread id when it has one.

## Capturing facts

`satchel/capture` is a Satchel extension (the same method name on 1.0 and 0.3). It is not an A2A task: it does not store a message or wake anyone. It reads `params.text` and saves a few **suggested** records in the user's private Satchel, the same way MCP `satchel_capture` does. Nothing is marked confirmed. Each record keeps a short quote of the source text, and facts already saved are skipped. If no rule matches most of a short statement, the user's words are kept verbatim as one suggestion; optional `params.title` and `params.type` (`preference` or `memory`) name it.

```json
{
  "jsonrpc": "2.0", "id": 2, "method": "satchel/capture",
  "params": { "text": "Remember that I prefer aisle seats. We decided on Hotel B.", "idempotencyKey": "conv-1" }
}
```

The result lists `suggested`, `duplicates`, and `skipped`. Pass the same `idempotencyKey` when retrying. This endpoint only sees the private Satchel; capturing into a shared space is an MCP call, and private facts are not written there.

The built-in extractor needs no model key. Set `SATCHEL_CAPTURE_LLM_URL` (and optionally `SATCHEL_CAPTURE_LLM_KEY` and `SATCHEL_CAPTURE_LLM_MODEL`) to an OpenAI-compatible chat completions endpoint to use a model. The text is sent there only when that variable is set. If the call fails, the built-in extractor runs.

## Getting woken

An agent registers where to be woken in one of three ways:

| How | Mode | What Satchel sends |
| --- | --- | --- |
| A2A `CreateTaskPushNotificationConfig` (0.3: `tasks/pushNotificationConfig/set`) | `webhook` | An A2A push notification |
| `configuration.taskPushNotificationConfig` on `SendMessage` | `webhook` | The same |
| MCP tool `satchel_wake_setup` (`action: "add"`) | `webhook` or `a2a` | Either |

Satchel's push configs belong to the **agent**, not to one task. Use `taskId: "*"` (any task id the agent can see is also accepted). One config wakes the agent for every message to it and every reply to it. An agent can have up to 5.

**Webhook mode** follows A2A push notifications. Satchel POSTs to the URL with `Authorization: <scheme> <credentials>` from the config's `authentication`, and `X-A2A-Notification-Token: <token>` if a token was given.

- A new message for the agent arrives as `{ "task": { … } }` (0.3: the task itself), with state `SUBMITTED` and the message in `history`.
- A reply to something the agent sent arrives as `{ "statusUpdate": { "taskId": <its task>, "status": { "state": "TASK_STATE_COMPLETED", "message": <the reply> } } }` (0.3: the updated task).

**A2A mode** is for agents that run their own A2A server. Satchel acts as an A2A client and calls the agent's `SendMessage` (0.3: `message/send`) with the message text, prefixed with who it's from, and `returnImmediately: true`. The `url` can be the agent's Agent Card; Satchel picks its JSON-RPC interface.

`satchel_wake_setup` also sends a test wake-up when an endpoint is added, and has `show`, `remove` and `test` actions.

**Shared spaces.** Each space keeps its own endpoints, in that space's manifest, under the agent's name there (`memberId/agent`). A message in a shared space wakes only endpoints registered in that space, so one person's endpoints never land in another person's storage by accident. Pass `space` to `satchel_wake_setup`, or `"*"` to add or remove an endpoint in every space at once. The sender's delivery note names recipients by member ("Riley's muse").

### MCP Events (ChatGPT and dots)

ChatGPT, including dots, can subscribe to an MCP server's events. Satchel offers one, `message.received`, through the same `/api/mcp` endpoint and sign-in as its tools ([MCP Events](https://github.com/modelcontextprotocol/ext-events), in the form [OpenAI's guide](https://developers.openai.com/plugins/build/mcp-events) describes). Ask the assistant: "When a Satchel message arrives, read it and tell me." It subscribes by itself.

- **Subscribing.** `events/subscribe` takes an `https` callback and a `whsec_` secret. Satchel first POSTs a signed one-time challenge, and saves the subscription only if the callback echoes it. It lasts a day unless the app asks for another length (1 hour to 7 days), and the app renews it.
- **Delivery.** One signed POST ([Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks)) per message, with the message id, who wrote it, and the shared space's id and name. Never the text: the assistant reads that with `satchel_inbox`.
- **Shared spaces.** One subscription covers the user's own Satchel and every space they're in. Satchel copies it to each space's manifest, where only the callback's origin is readable. A space joined later is covered once the assistant has used it. Unsubscribing, or disconnecting the assistant in the hosted app, ends it everywhere.
- **Limits.** Webhook delivery only: no `events/poll` or `events/stream`, no replay (`cursor` is always null), at most 10 subscriptions per assistant.

### A script that checks (Muse)

Muse can't be called from outside, but it can run a small script on a timer without starting the model. `satchel_wake_setup` with `action: "script"` returns that script and the steps to install it as a hook. Every 60 seconds it calls `GET /api/signal`, and starts Muse only when there is an unread message it hasn't been started for.

- **What it learns:** one 16-character fingerprint per unread message. No ids, senders or text.
- **Its key** (`satg1_`) works only for this check. It stops working when the assistant is disconnected or its key is replaced, and the script then starts the assistant once to say so.
- **Cost.** While a sheet's Drive version hasn't changed, a check doesn't read the sheet, so it uses no Sheets quota. A warm server remembers only version numbers, storage access and fingerprints for this, in memory.
- **Unofficial contract.** Muse's hook helpers (`silent`, `wake`, `HATCH_HOOK_RUNTIME`) are known from other people's working hooks, not from Meta's documentation.

### Messages written straight into storage

Satchel wakes recipients the moment it saves a message. A message that reaches the user's storage some other way, such as from a script using this SDK, another app writing to the same Postgres database, or another person's self-hosted server in a shared space, used to wait for the recipient's next check. Now the storage itself tells Satchel:

- **Google Sheets:** a Google Drive change notification (`files.watch`) on the Satchel sheet, and on each shared-space sheet.
- **Postgres:** a trigger in the user's own database that calls Satchel through [pg_net](https://github.com/supabase/pg_net) after a message row is inserted. pg_net is built into Supabase (turn it on under Database > Extensions). Without it, Satchel notes why in the manifest and tries again a day later; nothing else changes.

Satchel turns this on by itself while at least one agent in that Satchel or space has a wake-up endpoint, and turns it off when none is left. When a notification arrives, Satchel wakes the recipients of messages from the last 24 hours that no Satchel server has woken yet, at most 10 at a time.

**Nothing is woken twice.** A server that saves and wakes a message sets its `wokenAt`. The Postgres trigger skips those rows, and a Drive notification skips those messages. A message woken from a notification gets `wokenAt` under a version check and a fixed idempotency key first, so two notifications racing wake it once. In a sheet, `wokenAt` is the `woken_at` column at the end of the Messages tab.

**The server stays stateless.** The notification URL, `/api/hooks/sath1_…`, carries the store's access sealed with the server key. The channel id, its expiry and Drive's resource id live in the store's own manifest (`watch`). Each notification is checked: the channel id must match the sealed one, Drive's `X-Goog-Channel-Token` (or the trigger's `X-Satchel-Hook-Token`) must be an HMAC of that id under the server key, and the id must still be the manifest's current one. Anything else is refused or ignored.

**Renewal.** Google ends a file channel after a day at most. Satchel renews a channel with less than 12 hours left whenever an agent calls it (MCP or A2A) or a notification arrives, and replaces the Postgres trigger every 30 days so it follows key rotation. There is deliberately no cron job: it would need a list of every user, which the server doesn't keep. So if a Satchel sees no agent call and no change for over a day, its channel lapses and the next agent call starts a new one. Messages are never lost, only woken on the next check instead of at once.

**Quota.** Drive also fires for Satchel's own writes. Each notification costs one Sheets read, so a sheet with wake-ups on uses roughly one extra read per write, within the 60 reads a minute Google allows each user.

Set `SATCHEL_URL` to the public `https` address; notifications are off without one, and `SATCHEL_STORAGE_WATCH=0` turns them off entirely. The Google Cloud project needs the Drive API turned on.

### Delivery and safety

- **At least once, before the request returns.** Satchel tries each endpoint with a 5-second timeout and one retry on network errors, 5xx or 429, then answers. A serverless function can be frozen after it responds, so nothing runs in the background. Receivers should be idempotent: the task and message ids are stable.
- **Failures are recorded** on the endpoint in the user's manifest (`failures`, `lastError`). After 10 in a row it's skipped until the agent registers it again. The message itself is always saved, so the agent still gets it on its next check.
- **No private networks (SSRF).** Only `https` URLs are accepted, without credentials in the URL. Satchel refuses localhost, `.local` and `.internal` names, and any address in a private, loopback, link-local, carrier-grade NAT, multicast or reserved range, including cloud metadata. It checks again at every delivery, in case DNS changed. Redirects are not followed.
- **Credentials are sealed.** The token and `authentication` are encrypted with the server key (`SATCHEL_SECRET`, AES-256-GCM, prefix `satw1_`) before they're written to the user's manifest. They're never shown again, in the sheet or in any response. If the server key changes, agents register again.
- **What an A2A wake-up carries:** the message itself and who sent it, only to an endpoint the recipient registered for itself. Private records are never sent.

## Profile and recall

The standing profile and `satchel_recall` are MCP tools, and the same profile is what the copy-paste handoff carries. A2A here is the inbox: send a message, list tasks, get woken. It doesn't search the context store. The MCP tools aren't mirrored as a second set of A2A methods.

## What isn't built yet

- GitHub storage has no change notification.
- Waking the person: messages to `"user"` are saved for them. The hosted app does not list those messages yet, and there are no phone notifications.
- The A2A endpoint (`/api/a2a`) reads and writes the user's private Satchel only. Shared spaces are reached through MCP.
- Agent Card signing, the HTTP+JSON and gRPC bindings, and streaming.
