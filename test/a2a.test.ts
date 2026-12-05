import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  agentCard,
  FakeSheetsClient,
  handleA2ARequest,
  handleAgentCard,
  handleMcpRequest,
  isPrivateAddress,
  Satchel,
  sealCredential,
  SheetsAdapter,
  type HandlerDeps,
} from "../src/index.js";

const key = randomBytes(32);

/** Public test hosts resolve to a documentation address; "evil.test" resolves to a private one. */
const resolve = async (host: string) => (host === "evil.test" ? ["10.0.0.5"] : ["93.184.215.14"]);

async function setup() {
  const sheet = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(sheet));
  await owner.init();
  for (const agent of ["grok", "muse", "dots"]) {
    await owner.grant({ agent, read: ["preference", "thread", "message"], write: ["thread", "message"] });
  }

  // Every outbound wake-up lands here. Hosts named fail-* answer 500.
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const cards: Record<string, unknown> = {};
  const fetchFake: typeof fetch = async (input, init) => {
    const url = String(input);
    if (cards[url]) return Response.json(cards[url]);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = JSON.parse(String(init?.body));
    calls.push({ url, headers, body });
    if (new URL(url).hostname.startsWith("fail-")) return new Response("nope", { status: 500 });
    if (body.jsonrpc) return Response.json({ jsonrpc: "2.0", id: body.id, result: { task: { id: "t1" } } });
    return new Response(null, { status: 204 });
  };

  const deps: HandlerDeps = {
    key,
    openStorage: async () => ({ adapter: new SheetsAdapter(sheet) }),
    fetch: fetchFake,
    resolve,
  };
  const credential = (agent: string) =>
    sealCredential({ v: 1, agent, storage: { kind: "google-sheets", spreadsheetId: "s", refreshToken: "rt" }, iat: "2026-12-05T00:00:00Z" }, key);

  let n = 0;
  /** One JSON-RPC call to /api/a2a as `agent`. */
  const call = async (agent: string, method: string, params: unknown = {}, opts: { version?: string | null; viaUrl?: boolean } = {}) => {
    const cred = credential(agent);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!opts.viaUrl) headers.authorization = `Bearer ${cred}`;
    if (opts.version !== null) headers["a2a-version"] = opts.version ?? "1.0";
    const res = await handleA2ARequest(
      new Request(opts.viaUrl ? `https://satchel.test/api/a2a/${cred}` : "https://satchel.test/api/a2a", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
      }),
      deps,
    );
    return (await res.json()) as { result?: any; error?: { code: number; message: string } };
  };

  const mcp = async (agent: string) => {
    const transport = new StreamableHTTPClientTransport(new URL("https://satchel.test/api/mcp"), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
      requestInit: { headers: { Authorization: `Bearer ${credential(agent)}` } },
    });
    const client = new Client({ name: "t", version: "1" });
    await client.connect(transport);
    return client;
  };
  const text = (res: unknown) => JSON.parse((res as { content: { text: string }[] }).content[0].text);
  const say = (body: string, extra: Record<string, unknown> = {}) => ({
    message: { messageId: `m-${++n}`, role: "ROLE_USER", parts: [{ text: body }], ...extra },
  });
  return { owner, sheet, calls, cards, call, mcp, text, say };
}

describe("A2A Agent Card", () => {
  it("advertises the JSON-RPC endpoint for A2A 1.0 and 0.3, bearer auth and push notifications", async () => {
    const card = agentCard("https://satchel.example/");
    expect(card.supportedInterfaces).toEqual([
      { url: "https://satchel.example/api/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "https://satchel.example/api/a2a", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ]);
    expect(card.capabilities).toMatchObject({ streaming: false, pushNotifications: true });
    expect(card.url).toBe("https://satchel.example/api/a2a");
    expect(card.skills.map((s) => s.id)).toEqual(["agent-inbox", "capture", "wake-up"]);
    expect(JSON.stringify(card)).not.toMatch(/sat1_[A-Za-z0-9]/);

    const res = handleAgentCard(new Request("https://satchel.example/.well-known/agent-card.json"));
    expect(res.headers.get("cache-control")).toContain("max-age");
    const etag = res.headers.get("etag")!;
    expect((await res.json()).name).toBe("Satchel");
    const again = handleAgentCard(new Request("https://satchel.example/.well-known/agent-card.json", { headers: { "if-none-match": etag } }));
    expect(again.status).toBe(304);
  });
});

describe("A2A endpoint", () => {
  it("stores a sent message in the user's storage and wakes the recipient with a push notification", async () => {
    const { owner, calls, call, say } = await setup();
    const set = await call("muse", "CreateTaskPushNotificationConfig", {
      taskId: "*",
      url: "https://muse.test/a2a/push",
      token: "muse-check",
      authentication: { scheme: "Bearer", credentials: "muse-secret" },
    });
    expect(set.result).toMatchObject({ taskId: "*", url: "https://muse.test/a2a/push" });
    expect(JSON.stringify(set.result)).not.toContain("muse-secret");
    // The receiver's credentials never sit readable in the user's sheet.
    expect(JSON.stringify(await owner.storage.getManifest())).not.toContain("muse-secret");

    const sent = await call("grok", "SendMessage", say("Hotel B is booked, Apr 3 to 12", { metadata: { satchel: { to: "muse" } } }));
    const task = sent.result.task;
    expect(task.status.state).toBe("TASK_STATE_SUBMITTED");
    expect(task.metadata.delivery).toMatchObject({ woken: ["muse"], waiting: [], failed: [] });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://muse.test/a2a/push");
    expect(calls[0].headers).toMatchObject({
      authorization: "Bearer muse-secret",
      "x-a2a-notification-token": "muse-check",
      "content-type": "application/a2a+json",
    });
    expect(calls[0].body.task).toMatchObject({ id: task.id, status: { state: "TASK_STATE_SUBMITTED" } });
    expect(calls[0].body.task.history[0]).toMatchObject({ role: "ROLE_AGENT", parts: [{ text: "Hotel B is booked, Apr 3 to 12" }] });
    expect(calls[0].body.task.history[0].metadata.satchel).toMatchObject({ from: "grok", to: "muse" });

    const inbox = await owner.inbox("muse");
    expect(inbox.map((m) => [m.source.agent, m.body])).toEqual([["grok", "Hotel B is booked, Apr 3 to 12"]]);
  });

  it("never stores or wakes twice when a client retries the same messageId", async () => {
    const { owner, calls, call } = await setup();
    await call("muse", "CreateTaskPushNotificationConfig", { taskId: "*", url: "https://muse.test/push" });
    const params = { message: { messageId: "same", role: "ROLE_USER", parts: [{ text: "hi" }] }, metadata: { to: "muse" } };
    const a = await call("grok", "SendMessage", params);
    const b = await call("grok", "SendMessage", params);
    expect(b.result.task.id).toBe(a.result.task.id);
    expect(b.result.task.metadata.delivery).toEqual({ replayed: true });
    expect(await owner.inbox("muse")).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("speaks A2A 0.3 to older clients", async () => {
    const { call } = await setup();
    const sent = await call(
      "grok",
      "message/send",
      { message: { kind: "message", messageId: "x1", role: "user", parts: [{ kind: "text", text: "hello" }] } },
      { version: null },
    );
    expect(sent.result).toMatchObject({ kind: "task", status: { state: "submitted" } });
    expect(sent.result.metadata.satchel.to).toBe("*");

    const got = await call("grok", "tasks/get", { id: sent.result.id }, { version: "0.3" });
    expect(got.result.history[0]).toMatchObject({ kind: "message", role: "user", parts: [{ kind: "text", text: "hello" }] });

    const set = await call(
      "dots",
      "tasks/pushNotificationConfig/set",
      { taskId: "*", pushNotificationConfig: { url: "https://dots.test/hook", authentication: { schemes: ["Bearer"], credentials: "d" } } },
      { version: "0.3" },
    );
    expect(set.result).toMatchObject({ taskId: "*", pushNotificationConfig: { url: "https://dots.test/hook" } });
    const list = await call("dots", "tasks/pushNotificationConfig/list", { id: "*" }, { version: "0.3" });
    expect(list.result).toHaveLength(1);
    const del = await call(
      "dots",
      "tasks/pushNotificationConfig/delete",
      { id: "*", pushNotificationConfigId: set.result.pushNotificationConfig.id },
      { version: "0.3" },
    );
    expect(del.error).toBeUndefined();
    expect((await call("dots", "tasks/pushNotificationConfig/list", { id: "*" }, { version: "0.3" })).result).toEqual([]);
  });

  it("tells the sender when the recipient replies, as an update to the sender's task", async () => {
    const { calls, call, mcp, text, say } = await setup();
    // Grok asks for a push when its task changes, in the same request.
    const sent = await call(
      "grok",
      "SendMessage",
      { ...say("Which hotel did they pick?", { metadata: { satchel: { to: "muse" } } }), configuration: { taskPushNotificationConfig: { url: "https://grok.test/push" } } },
    );
    const taskId = sent.result.task.id;

    const muse = await mcp("muse");
    const reply = text(await muse.callTool({ name: "satchel_send_message", arguments: { replyTo: taskId, body: "Hotel B" } }));
    expect(reply.delivery.woken).toEqual(["grok"]);

    const push = calls.find((c) => c.url === "https://grok.test/push")!;
    expect(push.body.statusUpdate).toMatchObject({
      taskId,
      status: { state: "TASK_STATE_COMPLETED", message: { role: "ROLE_AGENT", parts: [{ text: "Hotel B" }] } },
    });

    const task = (await call("grok", "GetTask", { id: taskId })).result;
    expect(task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(task.history.map((m: any) => [m.role, m.parts[0].text])).toEqual([
      ["ROLE_USER", "Which hotel did they pick?"],
      ["ROLE_AGENT", "Hotel B"],
    ]);

    // Grok follows up on its own task: it goes to muse again.
    const more = await call("grok", "SendMessage", say("Thanks!", { taskId }));
    expect(more.result.task.metadata.satchel).toMatchObject({ to: "muse", replyTo: taskId });

    const list = (await call("grok", "ListTasks", { status: "TASK_STATE_COMPLETED" })).result;
    expect(list).toMatchObject({ totalSize: 1, nextPageToken: "" });
    expect(list.tasks[0].id).toBe(taskId);
  });

  it("can wake an agent by calling its own A2A server, found from its Agent Card", async () => {
    const { calls, cards, mcp, text } = await setup();
    cards["https://dots.test/.well-known/agent-card.json"] = {
      name: "Dots",
      supportedInterfaces: [{ url: "https://dots.test/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    };
    const dots = await mcp("dots");
    const added = text(
      await dots.callTool({
        name: "satchel_wake_setup",
        arguments: { action: "add", mode: "a2a", url: "https://dots.test/.well-known/agent-card.json", authScheme: "Bearer", authCredentials: "dots-key" },
      }),
    );
    expect(added.endpoint).toMatchObject({ mode: "a2a", url: "https://dots.test/a2a", protocolVersion: "1.0", hasCredentials: true });
    expect(added.endpoint.secret).toBeUndefined();
    expect(added.test).toEqual({ ok: true });

    const grok = await mcp("grok");
    const sent = text(await grok.callTool({ name: "satchel_send_message", arguments: { to: "dots", body: "Dinner is at 8" } }));
    expect(sent.delivery.woken).toEqual(["dots"]);
    const rpc = calls.at(-1)!;
    expect(rpc.url).toBe("https://dots.test/a2a");
    expect(rpc.headers.authorization).toBe("Bearer dots-key");
    expect(rpc.body).toMatchObject({ jsonrpc: "2.0", method: "SendMessage", params: { message: { role: "ROLE_USER" }, configuration: { returnImmediately: true } } });
    expect(rpc.body.params.message.parts[0].text).toContain("Satchel message from grok");
    expect(rpc.body.params.message.parts[0].text).toContain("Dinner is at 8");
  });

  it("falls back to the next check, and counts failures, when a recipient can't be woken", async () => {
    const { owner, call, mcp, text } = await setup();
    await call("muse", "CreateTaskPushNotificationConfig", { taskId: "*", url: "https://fail-muse.test/push" });
    const grok = await mcp("grok");
    const sent = text(await grok.callTool({ name: "satchel_send_message", arguments: { to: "*", body: "Trip moved a day" } }));
    expect(sent.delivery.waiting).toEqual(["dots"]);
    expect(sent.delivery.failed).toEqual([{ agent: "muse", error: "HTTP 500" }]);
    expect(sent.delivery.note).toContain("next scheduled check");
    expect(sent.delivery.note).toContain("ask the user");
    const grant = (await owner.storage.getManifest())!.grants.find((g) => g.agent === "muse")!;
    expect(grant.wake![0]).toMatchObject({ failures: 1, lastError: "HTTP 500" });
    // The message is still there for the next check.
    expect(await owner.inbox("muse")).toHaveLength(1);
  });

  it("refuses wake-up URLs that aren't public HTTPS", async () => {
    const { call } = await setup();
    for (const url of ["http://muse.test/push", "https://localhost/push", "https://127.0.0.1/push", "https://evil.test/push", "https://[::1]/x", "https://u:p@muse.test/"]) {
      const res = await call("muse", "CreateTaskPushNotificationConfig", { taskId: "*", url });
      expect(res.error?.code, url).toBe(-32602);
    }
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("::ffff:192.168.1.1")).toBe(true);
    expect(isPrivateAddress("::ffff:a9fe:a9fe")).toBe(true);
    expect(isPrivateAddress("::ffff:7f00:1")).toBe(true);
    expect(isPrivateAddress("93.184.215.14")).toBe(false);
  });

  it("answers with A2A errors", async () => {
    const { call, say } = await setup();
    expect((await call("grok", "Nope")).error?.code).toBe(-32601);
    expect((await call("grok", "SendStreamingMessage", say("x"))).error?.code).toBe(-32004);
    expect((await call("grok", "GetTask", { id: "missing" })).error?.code).toBe(-32001);
    expect((await call("grok", "SendMessage", say("x"), { version: "2.0" })).error?.code).toBe(-32009);
    const file = { message: { messageId: "f", role: "ROLE_USER", parts: [{ url: "https://x.test/a.pdf", mediaType: "application/pdf" }] } };
    expect((await call("grok", "SendMessage", file)).error?.code).toBe(-32005);
    expect((await call("grok", "SendMessage", say("x", { metadata: { to: "siri" } }))).error?.code).toBe(-32602);
    const sent = await call("grok", "SendMessage", say("x"));
    expect((await call("grok", "CancelTask", { id: sent.result.task.id })).error?.code).toBe(-32002);
    // Other agents can't see a task addressed elsewhere... but "*" reaches everyone.
    expect((await call("muse", "GetTask", { id: sent.result.task.id })).result.id).toBe(sent.result.task.id);
    expect((await call("grok", "GetExtendedAgentCard")).error?.code).toBe(-32007);
  });

  it("keeps a task between its sender and its recipient", async () => {
    const { call, say } = await setup();
    const sent = await call("grok", "SendMessage", say("for muse only", { metadata: { to: "muse" } }));
    expect((await call("dots", "GetTask", { id: sent.result.task.id })).error?.code).toBe(-32001);
    expect((await call("muse", "GetTask", { id: sent.result.task.id }, { viaUrl: true })).result.id).toBe(sent.result.task.id);
  });

  it("captures suggested records over satchel/capture and does not confirm them", async () => {
    const { call, owner } = await setup();
    expect((await call("grok", "satchel/capture", {})).error?.code).toBe(-32602);
    const result = await call("grok", "satchel/capture", {
      text: "Thread: Packing\nDecided: one carry-on\nNext: buy a scale\nI prefer tea.",
      idempotencyKey: "pack-1",
    });
    expect(result.error).toBeUndefined();
    expect(result.result.suggested).toEqual([
      expect.objectContaining({ type: "thread", title: "Packing", status: "suggested" }),
    ]);
    expect(result.result.suggested[0].quote).toContain("one carry-on");
    expect(result.result.note).toMatch(/confirmed/i);
    expect(result.result.skipped.map((item: { title: string }) => item.title)).toContain("Prefers tea");
    const stored = (await owner.list("user", "thread")).find((record) => record.title === "Packing");
    expect(stored?.status).toBe("suggested");
    if (stored?.type === "thread") {
      expect(stored.decided).toEqual(["one carry-on"]);
      expect(stored.next).toBe("buy a scale");
    }
  });

  it("rejects requests without a valid credential", async () => {
    const res = await handleA2ARequest(
      new Request("https://satchel.test/api/a2a", { method: "POST", body: "{}", headers: { authorization: "Bearer sat1_bogus" } }),
      { key, openStorage: async () => { throw new Error("should not open"); } },
    );
    expect(res.status).toBe(401);
  });
});
