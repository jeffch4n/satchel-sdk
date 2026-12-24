import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  checkSharing,
  cleanSharingRules,
  createSpace,
  decideShare,
  describeShare,
  exportFiles,
  FakeSheetsClient,
  handleMcpRequest,
  importFiles,
  joinSpace,
  MemoryAdapter,
  pendingShares,
  Satchel,
  sealCredential,
  SheetsAdapter,
  USER,
  type HandlerDeps,
  type SharingRules,
  type StorageTarget,
} from "../src/index.js";

const key = randomBytes(32);
const ALL = ["preference", "memory", "thread", "message"] as const;
const approvalsUrl = "https://satchel.test/api/connect/manage?tab=spaces";

/** Sam and Riley share "Home". Sam's rules are what's under test. */
async function home(rules?: Partial<SharingRules>) {
  const sheets = new Map(["sam", "riley", "home"].map((id) => [id, new FakeSheetsClient()]));
  const adapter = (id: string) => new SheetsAdapter(sheets.get(id)!);
  const target = (id: string, who: string): StorageTarget => ({ kind: "google-sheets", spreadsheetId: id, refreshToken: `rt-${who}` });
  const wakes: string[] = [];
  const sam = new Satchel(adapter("sam"));
  const riley = new Satchel(adapter("riley"));
  for (const s of [sam, riley]) {
    await s.init();
    for (const agent of ["muse", "dots"]) await s.grant({ agent, read: [...ALL], write: [...ALL] });
  }
  const link = await createSpace({ priv: sam, key, spaceName: "Home", yourName: "Sam", space: { adapter: adapter("home"), target: target("home", "sam") } });
  const join = () => joinSpace({ priv: riley, key, yourName: "Riley", space: { adapter: adapter("home"), target: target("home", "riley") } });
  await join();
  if (rules) await sam.setSpaceRules(link.id, cleanSharingRules(rules));
  const deps: HandlerDeps = {
    key,
    approvalsUrl,
    openStorage: async (t) => ({ adapter: adapter((t as { spreadsheetId: string }).spreadsheetId) }),
    resolve: async () => ["93.184.216.34"],
    fetch: (async (url: string | URL) => {
      wakes.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  };
  const connect = async (who: "sam" | "riley", agent = "muse") => {
    const cred = sealCredential({ v: 1, agent, storage: target(who, who), iat: "2026-12-24T00:00:00Z" }, key);
    const client = new Client({ name: agent, version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://satchel.test/api/mcp"), {
        fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
        requestInit: { headers: { Authorization: `Bearer ${cred}` } },
      }),
    );
    return async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      const text = res.content[0].text;
      return { text, isError: !!res.isError, json: () => JSON.parse(text) };
    };
  };
  const decide = (id: string, decision: "approve" | "decline") =>
    decideShare({
      priv: sam,
      key,
      id,
      decision,
      openSpace: async (t) => adapter((t as { spreadsheetId: string }).spreadsheetId),
      wake: { key, fetch: deps.fetch, resolve: deps.resolve },
    });
  return { sam, riley, link, join, space: new Satchel(adapter("home")), sheets, connect, decide, wakes };
}

const OPEN_KINDS = { mode: "rules", share: ["message", "preference", "memory", "thread", "forget"] } as const;
const rules = (extra: Partial<SharingRules> = {}) => cleanSharingRules({ ...OPEN_KINDS, share: [...OPEN_KINDS.share], ...extra });
const held = (r: SharingRules | undefined, body: string) => checkSharing(r, { kind: "message", input: { to: "all", body } });

describe("sharing rules", () => {
  it("holds nothing without rules, everything on ask, and everything when rules can't be read", () => {
    expect(held(undefined, "my password is x")).toEqual([]);
    expect(held(cleanSharingRules({ mode: "open" }), "my password is x")).toEqual([]);
    expect(held(cleanSharingRules({ mode: "ask" }), "hi")).toHaveLength(1);
    expect(held({ mode: "opne" } as never, "hi")).toHaveLength(1);
    expect(held({ mode: "rules" } as never, "hi")).toHaveLength(1);
    expect(cleanSharingRules({}).mode).toBe("ask");
  });

  it("holds kinds that aren't allowed", () => {
    const r = rules({ share: ["message"] });
    expect(held(r, "Dinner at 7?")).toEqual([]);
    expect(checkSharing(r, { kind: "memory", input: { type: "memory", title: "Dinner" } })).toEqual(["Memories need your approval here"]);
  });

  it("always holds secrets under rules", () => {
    for (const text of ["The wifi password is hunter2", "SSN 123-45-6789", "Card 4242 4242 4242 4242"]) expect(held(rules(), text), text).toHaveLength(1);
    expect(held(rules(), "Order 4242 4242 4242 4243")).toEqual([]);
  });

  it("holds contact details and money only when asked to", () => {
    const contact = ["mail sam@example.com", "call 415-555-0134", "call (415) 555 0134", "+44 20 7946 0958", "at 12 Elm Street"];
    const money = ["it's $250", "250 dollars", "€ 40", "40€", "about 1,200 USD"];
    for (const text of [...contact, ...money]) expect(held(rules(), text), text).toEqual([]);
    for (const text of contact) expect(held(rules({ contact: true }), text), text).toEqual(["Includes contact details"]);
    for (const text of money) expect(held(rules({ money: true }), text), text).toEqual(["Mentions an amount of money"]);
    for (const text of ["Pickup 2026-12-24 at 4", "from 2026-12-24T10:30:00Z", "Flight 815 seats 4", "2 adults 3 kids"]) {
      expect(held(rules({ contact: true, money: true }), text), text).toEqual([]);
    }
  });

  it("matches words whole, in any case, in every field, and through hidden characters", () => {
    const r = rules({ words: ["salary", "surprise party", "Zoë", "c++"] });
    for (const text of ["My SALARY", "salary's", "surprise  party", "surprise-party", "zoë called", "sal\u200bary", "learn C++ now"]) expect(held(r, text), text).toHaveLength(1);
    for (const text of ["salaryman", "a surprise", "partying"]) expect(held(r, text), text).toEqual([]);
    for (const input of [
      { type: "thread", title: "x", addOpen: ["ask about salary"] },
      { type: "thread", title: "x", decided: [{ text: "salary", sources: [] }] },
      { type: "thread", title: "x", next: "salary" },
      { type: "memory", title: "x", sourceUrl: "https://x.test/salary" },
      { type: "memory", title: "x", id: "salary" },
    ]) {
      expect(checkSharing(r, { kind: input.type as "thread", input })).toEqual(["Mentions “salary”"]);
    }
  });

  it("tidies rules", () => {
    const r = cleanSharingRules({ mode: "rules", share: ["message", "nope" as never], words: [" Salary ", "salary", "", "--", "x".repeat(100)], note: " n " });
    expect(r.share).toEqual(["message"]);
    expect(r.words).toEqual(["Salary", "x".repeat(60)]);
    expect(r.note).toBe("n");
  });
});

describe("approvals", () => {
  it("holds a message until the person approves, then sends it as the assistant and wakes the recipient", async () => {
    const { sam, space, connect, decide, wakes, link, sheets } = await home({ mode: "ask" });
    const muse = await connect("sam");
    const riley = await connect("riley");
    await riley("satchel_wake_setup", { action: "add", space: "Home", url: "https://riley.example/wake" });
    wakes.length = 0;

    const res = (await muse("satchel_send_message", { space: "Home", to: "Riley", body: "Can you do pickup Thursday?" })).json();
    expect(res).toMatchObject({ status: "held", space: link.id });
    expect(res.message).toContain(approvalsUrl);
    expect(wakes).toEqual([]);
    // Nothing about it is anywhere in the shared sheet: not the messages, not the log.
    expect(await space.storage.list()).toEqual([]);
    expect(JSON.stringify(await sheets.get("home")!.read(["Messages", "Log", "Manifest"]))).not.toContain("pickup");
    expect((await riley("satchel_inbox")).json().messages).toEqual([]);

    const [waiting] = await pendingShares(sam.storage);
    expect(waiting).toMatchObject({ id: res.id, agent: "muse", share: { kind: "message", toName: "Riley", spaceName: "Home" } });
    expect(describeShare(waiting.share)).toEqual([{ label: "To", text: "Riley" }, { label: "Message", text: "Can you do pickup Thursday?" }]);
    expect((await muse("satchel_inbox", { sent: true })).json().heldForApproval).toMatchObject([{ id: res.id, state: "pending" }]);
    expect((await muse("satchel_inbox")).json().heldForApproval).toBeUndefined();

    expect((await decide(res.id, "approve")).status).toBe("approved");
    const got = (await riley("satchel_inbox")).json().messages;
    expect(got.map((m: { body: string; source: { agent: string } }) => [m.body, m.source.agent.split("/")[1]])).toEqual([["Can you do pickup Thursday?", "muse"]]);
    expect(wakes).toEqual(["https://riley.example/wake"]);
    expect(await pendingShares(sam.storage)).toEqual([]);
    expect((await muse("satchel_inbox", { sent: true })).json().heldForApproval).toMatchObject([{ state: "approved" }]);
    await expect(decide(res.id, "approve")).rejects.toThrow("already approved");
    expect((await riley("satchel_inbox")).json().messages).toHaveLength(1);
  });

  it("declines for good, and answers a keyed retry with the decision", async () => {
    const { sam, space, connect, decide } = await home({ mode: "ask" });
    const muse = await connect("sam");
    const args = { space: "Home", type: "memory", title: "Sam is job hunting", idempotencyKey: "k1" };
    const first = (await muse("satchel_write", args)).json();
    expect((await muse("satchel_write", args)).json()).toMatchObject({ status: "held", id: first.id });
    expect(await pendingShares(sam.storage)).toHaveLength(1);
    expect((await decide(first.id, "decline")).status).toBe("declined");
    expect((await muse("satchel_write", args)).json()).toMatchObject({ status: "declined", id: first.id });
    expect(await pendingShares(sam.storage)).toEqual([]);
    expect(await space.storage.list()).toEqual([]);
  });

  it("doesn't queue the same thing twice while it waits, but does after a decision", async () => {
    const { sam, connect, decide } = await home({ mode: "ask" });
    const muse = await connect("sam");
    const send = async () => (await muse("satchel_send_message", { space: "Home", to: "Riley", body: "Yes" })).json();
    const a = await send();
    expect((await send()).id).toBe(a.id);
    await decide(a.id, "approve");
    const b = await send();
    expect(b).toMatchObject({ status: "held" });
    expect(b.id).not.toBe(a.id);
    expect(await pendingShares(sam.storage)).toHaveLength(1);
  });

  it("covers write, forget and capture, and leaves reads, previews and private writes alone", async () => {
    const { sam, space, connect, decide } = await home();
    const muse = await connect("sam");
    const made = (await muse("satchel_write", { space: "Home", type: "preference", title: "No peanuts" })).json().record;
    await sam.setSpaceRules((await sam.manifest()).spaces![0].id, cleanSharingRules({ mode: "ask" }));

    const edit = (await muse("satchel_write", { space: "Home", type: "preference", id: made.id, title: "No nuts", ifVersion: made.version })).json();
    expect(edit.status).toBe("held");
    expect((await muse("satchel_forget", { space: "Home", ids: [made.id] })).json().status).toBe("preview");
    const forget = (await muse("satchel_forget", { space: "Home", ids: [made.id], confirm: true })).json();
    expect(forget.status).toBe("held");
    const captured = (await muse("satchel_capture", { space: "Home", text: "I prefer window seats." })).json();
    expect(captured.suggested).toEqual([]);
    expect(captured.held).toHaveLength(1);
    expect(captured.heldNote).toContain("NOT shared yet");
    expect((await muse("satchel_write", { type: "memory", title: "Private note" })).json().status).toBe("written");
    expect((await space.storage.list()).map((r) => [r.title, r.version])).toEqual([["No peanuts", 1]]);
    expect(await pendingShares(sam.storage)).toHaveLength(3);

    expect((await decide(edit.id, "approve")).status).toBe("approved");
    expect((await space.storage.get(made.id))?.title).toBe("No nuts");
    // The record changed since the assistant asked to remove it, so approving that removes nothing.
    expect((await decide(forget.id, "approve")).status).toBe("conflict");
    expect((await space.storage.get(made.id))?.forgottenAt).toBeUndefined();
    expect((await decide(captured.held[0].id, "approve")).status).toBe("approved");
    expect((await space.list(USER, "preference")).map((r) => r.title).sort()).toEqual(["No nuts", "Prefers window seats"]);
    expect(await pendingShares(sam.storage)).toEqual([]);
  });

  it("lets an assistant ask first, even without rules", async () => {
    const { connect, space, sam } = await home();
    const muse = await connect("sam");
    expect((await muse("satchel_send_message", { space: "Home", to: "all", body: "Not sure about this", askFirst: true })).json().status).toBe("held");
    expect(await space.storage.list()).toEqual([]);
    expect((await pendingShares(sam.storage))[0].share.reasons).toEqual(["Your assistant asked you to check this first"]);
  });

  it("applies only to the person who set it, and tells the assistant the policy without the words", async () => {
    const { connect, space, sam } = await home({ mode: "rules", share: ["message"], words: ["salary"], note: "Keep it short" });
    const muse = await connect("sam");
    const riley = await connect("riley");
    expect((await riley("satchel_send_message", { space: "Home", to: "Sam", body: "Your salary?" })).json().status).toBe("written");
    expect((await muse("satchel_send_message", { space: "Home", to: "Riley", body: "Dinner?" })).json().status).toBe("written");
    const stopped = await muse("satchel_send_message", { space: "Home", to: "Riley", body: "My salary went up" });
    expect(stopped.json().status).toBe("held");
    expect(await space.storage.list()).toHaveLength(2);
    const view = (await muse("satchel_spaces")).json()[1].sharing;
    expect(view).toMatchObject({ approval: "needed for some things", withoutAsking: ["message"], note: "Keep it short" });
    expect(JSON.stringify(view)).not.toContain("salary");
    expect(JSON.stringify(await space.manifest())).not.toContain("salary");
    // Another of Sam's assistants can't see what's held.
    const dots = await connect("sam", "dots");
    for (const [tool, args] of [["satchel_list", {}], ["satchel_handoff", {}], ["satchel_recall", { query: "salary" }], ["satchel_inbox", { sent: true }]] as const) {
      expect((await dots(tool, args)).text).not.toContain("salary went up");
    }
  });

  it("keeps rules when the link is rewritten, by joining again or following a move", async () => {
    const { riley, join, link } = await home();
    await riley.setSpaceRules(link.id, cleanSharingRules({ mode: "ask" }));
    await join();
    expect((await riley.manifest()).spaces![0].rules?.mode).toBe("ask");
    await riley.linkSpace({ ...link, rules: undefined });
    await riley.linkSpace({ ...link, rules: cleanSharingRules({ mode: "open" }) });
    expect((await riley.manifest()).spaces![0].rules?.mode).toBe("ask");
    await expect(riley.setSpaceRules("spc_nope", cleanSharingRules({}))).rejects.toThrow("aren't in a space");
  });

  it("can't be approved after leaving the space, but can be declined", async () => {
    const { sam, connect, decide, link } = await home({ mode: "ask" });
    const muse = await connect("sam");
    const { id } = (await muse("satchel_send_message", { space: "Home", to: "Riley", body: "Hi" })).json();
    await sam.unlinkSpace(link.id);
    await expect(decide(id, "approve")).rejects.toThrow("aren't in Home anymore");
    expect(await pendingShares(sam.storage)).toHaveLength(1);
    expect((await decide(id, "decline")).status).toBe("declined");
  });

  it("survives export and import with what's waiting", async () => {
    const { sam, connect } = await home({ mode: "ask" });
    const muse = await connect("sam");
    await muse("satchel_send_message", { space: "Home", to: "Riley", body: "Hi" });
    const to = new MemoryAdapter();
    await importFiles(to, await exportFiles(sam.storage));
    expect(await pendingShares(to)).toEqual(await pendingShares(sam.storage));
  });
});
