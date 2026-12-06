import type { StorageAdapter } from "./adapter.js";
import {
  FORMAT_VERSION,
  RECORD_TYPES,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type RecordType,
} from "./types.js";

/**
 * The portable file layout: what users download, and how they move between
 * backends.
 *
 *   manifest.json
 *   preferences/<id>.md
 *   memories/<id>.md
 *   threads/<id>.md
 *   messages/<id>.md
 *   log/<YYYY-MM>.jsonl
 *
 * Each record is Markdown with front matter. Front-matter values are JSON,
 * which is also valid YAML, so any Markdown tool can read them.
 */
export type FileBundle = Record<string, string>;

const FOLDERS: Record<RecordType, string> = {
  preference: "preferences",
  memory: "memories",
  thread: "threads",
  message: "messages",
};

/** Front-matter keys in the order they are written. `body` is the Markdown below. */
const KEY_ORDER = [
  "id", "type", "title", "version", "status", "sensitivity", "source",
  "observedAt", "createdAt", "updatedAt", "supersededBy", "supersedes", "forgottenAt", "forgottenBy",
  "kind", "decided", "open", "next", "assignee", "citations",
  "to", "replyTo", "threadId", "expiresAt", "readBy", "wokenAt",
];

/** JSON with keys sorted at every level, so the same data always exports to the same bytes. */
export function stableJson(value: unknown, indent?: number): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]))
        : v;
  return JSON.stringify(sort(value), null, indent);
}

export function recordToMarkdown(record: ContextRecord): string {
  const { body, ...meta } = record;
  const lines = ["---"];
  for (const key of KEY_ORDER) {
    const value = (meta as Record<string, unknown>)[key];
    if (value !== undefined) lines.push(`${key}: ${stableJson(value)}`);
  }
  lines.push("---", "", "");
  // Always exactly one trailing newline is added, and exactly one is stripped on read.
  return lines.join("\n") + body + "\n";
}

export function markdownToRecord(text: string): ContextRecord {
  const match = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error("Missing front matter");
  const meta: Record<string, unknown> = {};
  for (const line of match[1].split("\n")) {
    const i = line.indexOf(": ");
    if (i < 0) continue;
    meta[line.slice(0, i)] = JSON.parse(line.slice(i + 2));
  }
  let body = match[2];
  if (body.endsWith("\n")) body = body.slice(0, -1);
  const record = { ...meta, body } as unknown as ContextRecord;
  if (!RECORD_TYPES.includes(record.type) || !record.id) throw new Error("Not a Satchel record");
  return record;
}

export async function exportFiles(storage: StorageAdapter): Promise<FileBundle> {
  const manifest = await storage.getManifest();
  if (!manifest) throw new Error("Nothing to export: store has no manifest");
  const files: FileBundle = { "manifest.json": stableJson(manifest, 2) + "\n" };
  for (const record of await storage.list()) {
    files[`${FOLDERS[record.type]}/${record.id}.md`] = recordToMarkdown(record);
  }
  for (const event of await storage.readLog()) {
    const path = `log/${event.at.slice(0, 7)}.jsonl`;
    files[path] = (files[path] ?? "") + stableJson(event) + "\n";
  }
  return files;
}

export async function importFiles(storage: StorageAdapter, files: FileBundle): Promise<void> {
  const manifestText = files["manifest.json"];
  if (!manifestText) throw new Error("Export has no manifest.json");
  const manifest = JSON.parse(manifestText) as Manifest;
  if (manifest.format !== "satchel" || manifest.formatVersion > FORMAT_VERSION) {
    throw new Error(`Unsupported export format ${manifest.format} v${manifest.formatVersion}`);
  }
  const records: ContextRecord[] = [];
  const log: LogEvent[] = [];
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (path.endsWith(".md")) records.push(markdownToRecord(text));
    if (path.startsWith("log/") && path.endsWith(".jsonl")) {
      for (const line of text.split("\n")) if (line.trim()) log.push(JSON.parse(line));
    }
  }
  log.sort((a, b) => a.at.localeCompare(b.at));
  await storage.init();
  await storage.importAll(records, log);
  await storage.setManifest(manifest);
}

/** Copy everything from one backend to another, e.g. Google Sheets to Postgres. */
export async function migrate(from: StorageAdapter, to: StorageAdapter): Promise<void> {
  await importFiles(to, await exportFiles(from));
}
