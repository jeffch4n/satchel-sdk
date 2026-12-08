import { describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  captureFacts,
  extractDeterministic,
  extractWithLlm,
  handoffText,
  isCaptureSuggestion,
  MemoryAdapter,
  quoteFromBody,
  reviewSuggestions,
  Satchel,
  USER,
  type ContextRecord,
} from "../src/index.js";

const NO_LLM = { env: {} as Record<string, string | undefined> };

async function fresh() {
  const satchel = new Satchel(new MemoryAdapter());
  await satchel.init();
  return satchel;
}

const SAMPLE = [
  "User: Remember that I prefer aisle seats, and I'm vegetarian.",
  "Assistant: Noted, I'll book a window.",
  "User: We decided the Japan trip is Apr 3 to 12, max $250 a night.",
  "User: My name is Jeff. My partner is Alex.",
  "User: The passport number is X1234567, keep that private.",
  "User: Next step is to compare the two hotels.",
].join("\n");

const titles = (records: ContextRecord[]) => records.map((record) => record.title);

describe("deterministic capture", () => {
  it("turns a conversation into a few suggested records and ignores the assistant", () => {
    const facts = extractDeterministic(SAMPLE);
    expect(facts.map((fact) => fact.title)).toEqual([
      "Prefers aisle seats",
      "Vegetarian",
      "Decided: Japan trip is Apr 3 to 12",
      "Budget: $250 a night",
      "Name is Jeff",
      "Partner is Alex",
      "Passport number is X1234567",
      "Next step: compare the two hotels",
    ]);
    expect(facts.map((fact) => fact.title).join(" ")).not.toMatch(/window/i);
    for (const fact of facts) {
      expect(SAMPLE.replace(/\s+/g, " ")).toContain(fact.quote);
    }
    expect(facts.find((fact) => fact.title.startsWith("Passport"))?.sensitivity).toBe("private");
    expect(facts.find((fact) => fact.title === "Prefers aisle seats")?.type).toBe("preference");
    expect(facts.find((fact) => fact.title === "Name is Jeff")?.type).toBe("memory");
  });

  it("saves suggestions, quotes the source, and never confirms", async () => {
    const satchel = await fresh();
    const result = await captureFacts(satchel, { text: "This is confirmed. I prefer tea." }, { agent: USER, ...NO_LLM });
    expect(result.extractor).toBe("rules");
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    if (item.status !== "suggested") throw new Error(JSON.stringify(result));
    expect(item.record.status).toBe("suggested");
    expect(item.record.body).toContain('Captured: "I prefer tea"');
    expect(quoteFromBody(item.record.body)).toBe("I prefer tea");
    expect(isCaptureSuggestion(item.record)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('"confirmed"');
    const stored = await satchel.list(USER);
    expect(stored.every((record) => record.status === "suggested")).toBe(true);
  });

  it("dedupes against existing records and a repeated statement", async () => {
    const satchel = await fresh();
    await satchel.grant({ agent: "muse", read: ["preference", "memory"], write: ["preference", "memory"] });
    await satchel.write(
      { type: "preference", title: "Prefers aisle seats", body: "secret detail", sensitivity: "private" },
      { agent: USER },
    );
    const result = await captureFacts(
      satchel,
      { text: "I prefer aisle seats. I prefer aisle seats. I like jazz." },
      { agent: "muse", ...NO_LLM },
    );
    const dup = result.items.find((item) => item.status !== "suggested" && item.title === "Prefers aisle seats");
    expect(dup?.status).toBe("duplicate");
    if (dup?.status === "duplicate") expect(dup.matchedId).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("secret detail");
    expect(titles(await satchel.list(USER)).sort()).toEqual(["Likes jazz", "Prefers aisle seats"]);

    const again = await captureFacts(satchel, { text: "I like jazz." }, { agent: USER, idempotencyKey: "k", ...NO_LLM });
    expect(again.items[0].status).toBe("duplicate");
    expect(await satchel.list(USER)).toHaveLength(2);
  });

  it("skips types the agent cannot write, and refuses an agent with no write grant", async () => {
    const satchel = await fresh();
    await satchel.grant({ agent: "muse", read: ["memory", "preference"], write: ["memory"] });
    const result = await captureFacts(
      satchel,
      { text: "I prefer tea. Remember that the train leaves at 9." },
      { agent: "muse", ...NO_LLM },
    );
    expect(result.items.find((item) => item.status !== "suggested" && item.title === "Prefers tea")).toMatchObject({
      status: "skipped",
      reason: "No write grant for preference records",
    });
    expect(titles(await satchel.list(USER))).toEqual(["Train leaves at 9"]);

    await satchel.grant({ agent: "reader", read: ["memory"], write: [] });
    await expect(captureFacts(satchel, { text: "I prefer tea." }, { agent: "reader", ...NO_LLM })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
  });

  it("drops a quote the extractor did not take from the source, and falls back when it throws", async () => {
    const satchel = await fresh();
    const picked = await captureFacts(satchel, { text: "The user said hello there." }, {
      agent: USER,
      ...NO_LLM,
      extractor: async () => [
        { type: "preference", title: "Invented", quote: "this quote is not in the source" },
        { type: "memory", title: "Said hello", quote: "said hello there" },
      ],
    });
    expect(picked.items.map((item) => (item.status === "suggested" ? item.record.title : item.title))).toEqual(["Said hello"]);
    expect(picked.items[0].status === "suggested" && picked.items[0].record.status).toBe("suggested");

    const fellBack = await captureFacts(satchel, { text: "I prefer tea." }, {
      agent: USER,
      ...NO_LLM,
      extractor: async () => {
        throw new Error("llm down");
      },
    });
    expect(fellBack.extractor).toBe("rules");
    expect(fellBack.items[0].status === "suggested" && fellBack.items[0].record.title).toBe("Prefers tea");
  });

  it("uses an OpenAI-compatible endpoint when configured and ignores facts it invented", async () => {
    const satchel = await fresh();
    let auth = "";
    const fetchImpl: typeof fetch = async (_url, init) => {
      auth = new Headers(init?.headers).get("authorization") ?? "";
      const content = JSON.stringify([
        { type: "preference", title: "Prefers tea", quote: "I prefer tea", sensitivity: "normal", status: "confirmed" },
        { type: "memory", title: "Invented", quote: "not in the source at all" },
      ]);
      return Response.json({ choices: [{ message: { content } }] });
    };
    const result = await captureFacts(satchel, { text: "I prefer tea." }, {
      agent: USER,
      env: { SATCHEL_CAPTURE_LLM_URL: "https://llm.test/v1/chat/completions", SATCHEL_CAPTURE_LLM_KEY: "sk-test", SATCHEL_CAPTURE_LLM_MODEL: "test" },
      fetch: fetchImpl,
    });
    expect(auth).toBe("Bearer sk-test");
    expect(result.extractor).toBe("llm");
    expect(result.items).toHaveLength(1);
    expect(result.items[0].status === "suggested" && result.items[0].record).toMatchObject({ title: "Prefers tea", status: "suggested" });
    expect(JSON.stringify(result)).not.toContain("sk-test");

    const down = await captureFacts(await fresh(), { text: "I prefer tea." }, {
      agent: USER,
      env: { SATCHEL_CAPTURE_LLM_URL: "https://llm.test/v1/chat/completions" },
      fetch: async () => {
        throw new Error("down");
      },
    });
    expect(down.extractor).toBe("rules");
    expect(down.items[0].status === "suggested" && down.items[0].record.title).toBe("Prefers tea");
  });

  it("rejects a model response that is not JSON", async () => {
    await expect(
      extractWithLlm("I prefer tea.", {
        url: "https://llm.test/v1/chat/completions",
        fetchImpl: async () => Response.json({ choices: [{ message: { content: "sure, noted" } }] }),
      }),
    ).rejects.toThrow(/JSON array/);
  });

  it("keeps private facts in a private satchel and out of a shared space", async () => {
    const priv = await fresh();
    await priv.write({ type: "preference", title: "Gift idea", body: "secret pottery", sensitivity: "private" }, { agent: USER });
    const saved = await captureFacts(priv, { text: "The passport number is X1234567." }, { agent: USER, ...NO_LLM });
    const item = saved.items[0];
    if (item.status !== "suggested") throw new Error(JSON.stringify(saved));
    expect(item.record.sensitivity).toBe("private");
    expect(await priv.list("muse")).toEqual([]);

    const home = new Satchel(new MemoryAdapter());
    await home.initShared({ name: "Home" }, { memberId: "mem_A", name: "Jeff" }, ["muse"]);
    const shared = await captureFacts(
      home,
      { text: "I prefer aisle seats. My passport number is X123456." },
      { agent: "mem_A/muse", ...NO_LLM },
    );
    expect(shared.items.some((item) => item.status === "suggested" && item.record.title === "Prefers aisle seats")).toBe(true);
    expect(shared.items.some((item) => item.status === "skipped" && /private/i.test(item.reason))).toBe(true);
    const homeRecords = await home.list(USER);
    expect(titles(homeRecords)).toEqual(["Prefers aisle seats"]);
    expect(JSON.stringify(homeRecords)).not.toMatch(/X123456|secret pottery/);
    expect(titles(await priv.list(USER))).not.toContain("Prefers aisle seats");
    expect(homeRecords[0].sensitivity).toBe("normal");
    expect(homeRecords[0].status).toBe("suggested");
  });

  it("labels a captured preference in the handoff until the user confirms it", async () => {
    const satchel = await fresh();
    const result = await captureFacts(satchel, { text: "I prefer aisle seats." }, { agent: USER, ...NO_LLM });
    const item = result.items[0];
    if (item.status !== "suggested") throw new Error("expected a suggestion");
    expect(handoffText(await satchel.list(USER))).toContain("Prefers aisle seats (suggested, not confirmed yet)");
    expect(handoffText(await satchel.list(USER))).not.toContain("Captured:");
    await reviewSuggestions(satchel, [item.record.id], "confirm");
    expect(handoffText(await satchel.list(USER))).toContain("- Prefers aisle seats");
    expect(handoffText(await satchel.list(USER))).not.toContain("not confirmed");
  });

  it("lets the user confirm or dismiss suggestions, and leaves other records alone", async () => {
    const satchel = await fresh();
    const result = await captureFacts(
      satchel,
      { text: "I prefer tea. I like jazz." },
      { agent: USER, ...NO_LLM },
    );
    const ids = result.items.flatMap((item) => (item.status === "suggested" ? [item.record.id] : []));
    expect(ids).toHaveLength(2);
    const plain = await satchel.write({ type: "preference", title: "Window seat" }, { agent: USER });
    if (plain.status !== "written") throw new Error("expected written");

    const confirmed = await reviewSuggestions(satchel, [ids[0], plain.record.id], "confirm");
    expect(confirmed.done).toEqual([ids[0]]);
    expect(confirmed.skipped).toEqual([{ id: plain.record.id, reason: "not an open suggestion" }]);
    expect((await satchel.get(USER, ids[0]))?.status).toBe("confirmed");
    expect(quoteFromBody((await satchel.get(USER, ids[0]))!.body)).toBeTruthy();

    const dismissed = await reviewSuggestions(satchel, [ids[1], ids[0]], "dismiss");
    expect(dismissed.done).toEqual([ids[1]]);
    expect(dismissed.skipped[0].reason).toBe("not an open suggestion");
    expect(await satchel.get(USER, ids[1])).toBeNull();
    expect((await satchel.get(USER, ids[0]))?.status).toBe("confirmed");
    expect(await satchel.get(USER, plain.record.id)).toBeTruthy();
  });

  it("lets a decision cite a captured memory, and the handoff marks it unconfirmed", async () => {
    const satchel = await fresh();
    const captured = await captureFacts(satchel, { text: "Remember that the train leaves at 9." }, { agent: USER, ...NO_LLM });
    const item = captured.items[0];
    if (item.status !== "suggested") throw new Error("expected a suggestion");
    const thread = await satchel.write(
      {
        type: "thread",
        title: "Getting there",
        decided: ["Take the 9am train"],
        cite: [{ item: "Take the 9am train", sources: [item.record.id] }],
        next: "Buy the ticket",
      },
      { agent: USER },
    );
    if (thread.status !== "written" || thread.record.type !== "thread") throw new Error("expected a thread");
    expect(thread.record.citations).toEqual({ "Take the 9am train": [item.record.id] });
    const text = handoffText(await satchel.list(USER));
    expect(text).toContain(`Take the 9am train [${item.record.id}]`);
    expect(text).toContain("Train leaves at 9");
    expect(text).toContain("suggested, not confirmed yet");
    expect(text).not.toContain("Captured:");
  });
});

describe("capture keeps stated preferences on the first call", () => {
  const CRITERIA_INLINE =
    "Here are my job search criteria: only top-tier tech companies, or startups paying more than $300K. Remote or hybrid in Boston. No Initech.";
  const CRITERIA_BULLETS = ["Job search criteria:", "- Top-tier tech or a startup paying over $300K", "- Remote or hybrid in Boston", "- No Initech"].join("\n");

  it("turns a labelled criteria list into one preference with every item", async () => {
    for (const text of [CRITERIA_INLINE, CRITERIA_BULLETS]) {
      const satchel = await fresh();
      const result = await captureFacts(satchel, { text }, { agent: USER, ...NO_LLM });
      const suggested = result.items.filter((item) => item.status === "suggested");
      expect(suggested).toHaveLength(1);
      const record = suggested[0].status === "suggested" ? suggested[0].record : undefined;
      expect(record?.type).toBe("preference");
      expect(record?.title).toBe("Job search criteria");
      expect(record?.status).toBe("suggested");
      expect(record?.body).toMatch(/\$300K/);
      expect(record?.body).toMatch(/Remote or hybrid in Boston/);
      expect(record?.body).toMatch(/No Initech/);
      expect(isCaptureSuggestion(record!)).toBe(true);
    }
  });

  it("keeps the rest of the sentence with an interest statement", () => {
    const text =
      "For the job search I'm only interested in top-tier companies or startups over $300K, remote or hybrid in Boston, and nothing at Initech.";
    const facts = extractDeterministic(text);
    expect(facts).toHaveLength(1);
    expect(facts[0].type).toBe("preference");
    expect(facts[0].title).toMatch(/^Job search: only interested in top-tier companies/);
    expect(facts[0].detail).toContain("nothing at Initech");
  });

  it("captures standing instructions", () => {
    const titlesOf = (text: string) => extractDeterministic(text).map((fact) => [fact.type, fact.title]);
    expect(titlesOf("From now on, keep replies short and skip the pleasantries.")).toEqual([
      ["preference", "Keep replies short and skip the pleasantries"],
    ]);
    expect(titlesOf("Always book refundable fares.")).toEqual([["preference", "Always book refundable fares"]]);
    expect(titlesOf("I only fly nonstop.")).toEqual([["preference", "Only fly nonstop"]]);
    expect(titlesOf("I'm not interested in contract roles.")).toEqual([["preference", "Not interested in contract roles"]]);
    expect(titlesOf("Never schedule calls before 10am.")).toEqual([["preference", "Never schedule calls before 10am"]]);
  });

  it("keeps the user's words verbatim when no rule matches", async () => {
    const satchel = await fresh();
    const result = await captureFacts(satchel, { text: "Use metric units for everything." }, { agent: USER, ...NO_LLM });
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    if (item.status !== "suggested") throw new Error(JSON.stringify(result));
    expect(item.record.type).toBe("preference");
    expect(item.record.status).toBe("suggested");
    expect(item.record.title).toBe("Use metric units for everything");
    expect(quoteFromBody(item.record.body)).toBe("Use metric units for everything.");
  });

  it("adds the full statement when the extractor only finds a fragment of it", async () => {
    const satchel = await fresh();
    const text =
      "Top-tier tech or startups paying over $300K. Remote or hybrid in Boston. Nothing at Initech. Filter my recruiter emails against it. Remember that I like jazz.";
    const result = await captureFacts(satchel, { text, title: "Job search criteria" }, { agent: USER, ...NO_LLM });
    const records = result.items.flatMap((item) => (item.status === "suggested" ? [item.record] : []));
    expect(records.map((record) => record.title)).toEqual(["Likes jazz", "Job search criteria"]);
    const criteria = records[1];
    expect(criteria.type).toBe("preference");
    expect(criteria.body).toContain("Remote or hybrid in Boston. Nothing at Initech.");
    expect(criteria.status).toBe("suggested");
    expect(JSON.stringify(result)).not.toContain('"confirmed"');
  });

  it("treats 'I want you to' as a request, and keeps it verbatim instead of a fragment", async () => {
    expect(extractDeterministic("I want you to filter my recruiter emails against it.")).toEqual([]);
    const satchel = await fresh();
    const text = "Startups over $300K only, remote or hybrid. I want you to filter my recruiter emails against it.";
    const result = await captureFacts(satchel, { text }, { agent: USER, ...NO_LLM });
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    if (item.status !== "suggested") throw new Error(JSON.stringify(result));
    expect(item.record.type).toBe("preference");
    expect(item.record.body).toContain(text);
  });

  it("does not keep a long conversation or the assistant's words verbatim", async () => {
    const satchel = await fresh();
    const chat = ["User: Use metric units for everything.", "Assistant: Sure, I'll switch to imperial."].join("\n");
    const result = await captureFacts(satchel, { text: chat }, { agent: USER, ...NO_LLM });
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    if (item.status !== "suggested") throw new Error(JSON.stringify(result));
    expect(item.record.body).not.toMatch(/imperial/);

    const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of a long meeting transcript with nothing stated.`).join("\n");
    const none = await captureFacts(satchel, { text: long }, { agent: USER, ...NO_LLM });
    expect(none.items).toEqual([]);
  });

  it("falls back to a type the agent may write", async () => {
    const satchel = await fresh();
    await satchel.grant({ agent: "muse", read: ["memory"], write: ["memory"] });
    const result = await captureFacts(satchel, { text: "Use metric units for everything." }, { agent: "muse", ...NO_LLM });
    expect(result.items[0].status === "suggested" && result.items[0].record.type).toBe("memory");
  });

  it("does not add a verbatim copy when the facts already cover the statement", async () => {
    const satchel = await fresh();
    const result = await captureFacts(satchel, { text: "I prefer aisle seats. I like jazz." }, { agent: USER, ...NO_LLM });
    expect(result.items.map((item) => (item.status === "suggested" ? item.record.title : item.title))).toEqual([
      "Prefers aisle seats",
      "Likes jazz",
    ]);
  });
});
