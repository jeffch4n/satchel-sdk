import { createHash } from "node:crypto";
import { SATCHEL_EXTENSION } from "./model.js";

/** Satchel's version, as advertised in its Agent Card. */
export const SATCHEL_VERSION = "0.2.0";

/** Where A2A clients send requests, relative to the deployment. */
export const A2A_PATH = "/api/a2a";

/**
 * Satchel's public A2A Agent Card, served at /.well-known/agent-card.json.
 * It names no user: every request carries the agent's own Satchel credential,
 * which says whose storage to use.
 *
 * The card is A2A 1.0, with the 0.3 fields (`url`, `protocolVersion`,
 * `preferredTransport`, `security`) alongside so older clients can read it.
 * Each version ignores the other's fields.
 */
export function agentCard(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, "");
  const url = base + A2A_PATH;
  const bearer = {
    description: "The Satchel credential (sat1_…) the user issued to this agent. Each agent gets its own and the user can revoke it.",
    bearerFormat: "sat1",
  };
  return {
    name: "Satchel",
    description:
      "Satchel is the user's own context and agent inbox, kept in storage they own (a Google Sheet or Postgres). " +
      "Send a message to leave a note for one of the user's other assistants; Satchel stores it in the user's storage and wakes the recipient over A2A if it registered a push endpoint. " +
      "Register a push notification config to be woken when a message arrives for you.",
    supportedInterfaces: [
      { url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ],
    provider: { organization: "Satchel", url: base },
    version: SATCHEL_VERSION,
    documentationUrl: SATCHEL_EXTENSION,
    capabilities: {
      streaming: false,
      pushNotifications: true,
      extendedAgentCard: false,
      extensions: [
        {
          uri: SATCHEL_EXTENSION,
          description: "Optional metadata.satchel on messages: to (recipient agent, \"user\" or \"*\"), subject, threadId, expiresInDays.",
          required: false,
        },
      ],
    },
    securitySchemes: {
      satchel: {
        httpAuthSecurityScheme: { scheme: "Bearer", ...bearer },
        // A2A 0.3 spelling of the same scheme.
        type: "http",
        scheme: "bearer",
        ...bearer,
      },
    },
    securityRequirements: [{ schemes: { satchel: { list: [] } } }],
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "agent-inbox",
        name: "Leave a message for another assistant",
        description:
          "Stores a short note for one of the user's assistants (or \"*\" for all of them) in the user's own storage and wakes the recipient if it can be woken. " +
          "Set metadata.satchel.to to the recipient; to reply, send with taskId set to the message you're answering. Returns a task that completes when someone replies.",
        tags: ["messaging", "inbox", "handoff", "context"],
        examples: ["Tell Muse the hotel is booked: Hotel B, Apr 3 to 12."],
        inputModes: ["text/plain", "application/json"],
        outputModes: ["text/plain"],
      },
      {
        id: "capture",
        name: "Capture facts from a conversation",
        description:
          "Call satchel/capture with { text } and Satchel saves a few suggested records from that text in the user's private Satchel. " +
          "They stay suggested until the user confirms them. Nothing is marked confirmed. Use MCP to capture into a shared space.",
        tags: ["context", "memory", "capture"],
        examples: ['satchel/capture { "text": "Remember that I prefer aisle seats. We decided on Hotel B." }'],
        inputModes: ["text/plain", "application/json"],
        outputModes: ["application/json"],
      },
      {
        id: "wake-up",
        name: "Wake me when a message arrives",
        description:
          "Register a push notification config (any taskId, or \"*\") and Satchel POSTs an A2A task update to your HTTPS endpoint whenever a message for you arrives or someone replies to you.",
        tags: ["push", "webhook", "notifications"],
        examples: ["CreateTaskPushNotificationConfig { taskId: \"*\", url: \"https://agent.example.com/a2a/push\", token: \"…\" }"],
      },
    ],
    // A2A 0.3 fields.
    protocolVersion: "0.3.0",
    url,
    preferredTransport: "JSONRPC",
    security: [{ satchel: [] }],
  };
}

/** GET /.well-known/agent-card.json, with caching headers as A2A recommends. */
export function handleAgentCard(req: Request, configuredUrl?: string): Response {
  const base = configuredUrl || new URL(req.url).origin;
  const body = JSON.stringify(agentCard(base), null, 2);
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  const headers = {
    "content-type": "application/json",
    "cache-control": "public, max-age=3600",
    etag,
    "access-control-allow-origin": "*",
  };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : body, { status: 200, headers });
}
