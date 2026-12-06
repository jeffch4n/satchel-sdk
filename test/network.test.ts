import { describe, expect, it } from "vitest";
import pg from "pg";
import { checkPostgresUrl, isPrivateHostname, PrivateNetworkError, publicOnlyStream } from "../src/index.js";
import { allowPrivateDatabases } from "../src/server/handler.js";

const fakeLookup = (answers: Record<string, string>) =>
  ((host: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => {
    const a = answers[host];
    if (!a) return cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
    cb(null, [{ address: a, family: a.includes(":") ? 6 : 4 }]);
  }) as never;

const tryConnect = (url: string, stream: () => import("node:net").Socket) => {
  const client = new pg.Client({ connectionString: url, stream, connectionTimeoutMillis: 3000 });
  return client.connect().finally(() => client.end().catch(() => undefined));
};

describe("private network guard", () => {
  it("knows private host names", () => {
    for (const h of ["localhost", "db.localhost", "printer.local", "metadata.google.internal", "127.0.0.1", "10.1.2.3", "[::1]", "169.254.169.254"]) {
      expect(isPrivateHostname(h), h).toBe(true);
    }
    for (const h of ["db.example.com", "aws-0-us-east-1.pooler.supabase.com", "93.184.215.14"]) expect(isPrivateHostname(h), h).toBe(false);
  });

  it("refuses private URLs when publicOnly", () => {
    const bad = [
      "postgres://u:p@localhost/db",
      "postgres://u:p@127.0.0.1:5432/db",
      "postgres://u:p@10.0.0.5/db",
      "postgresql://u:p@[::1]/db",
      "postgres://u:p@db.example.com/db?host=/var/run/postgresql",
      "postgres://u:p@db.example.com/db?hostaddr=169.254.169.254",
    ];
    for (const u of bad) expect(() => checkPostgresUrl(u, { publicOnly: true }), u).toThrow(/public address/);
    expect(checkPostgresUrl("postgres://u:p@db.example.com/db", { publicOnly: true })).toBe("postgres://u:p@db.example.com/db");
    // Without the option, self-hosted scripts may still use local databases.
    expect(checkPostgresUrl("postgres://u:p@localhost/db")).toBe("postgres://u:p@localhost/db");
  });

  it("refuses a public name that resolves to a private address, at connect time", async () => {
    const stream = publicOnlyStream(fakeLookup({ "sneaky.example.com": "127.0.0.1" }));
    await expect(tryConnect("postgres://u:p@sneaky.example.com:5432/db", stream)).rejects.toBeInstanceOf(PrivateNetworkError);
  });

  it("refuses private IP literals and Unix sockets at connect time", async () => {
    const stream = publicOnlyStream(fakeLookup({}));
    await expect(tryConnect("postgres://u:p@127.0.0.1:5432/db", stream)).rejects.toBeInstanceOf(PrivateNetworkError);
    await expect(tryConnect("postgres://u:p@x/db?host=/tmp", stream)).rejects.toBeInstanceOf(PrivateNetworkError);
  });

  it("is on by default for deployments, with an opt-out", () => {
    expect(allowPrivateDatabases({})).toBe(false);
    expect(allowPrivateDatabases({ SATCHEL_ALLOW_PRIVATE_DATABASES: "1" })).toBe(true);
  });
});

describe("storage error reasons", async () => {
  const { describeStorageError } = await import("../src/server/handler.js");
  it("names common failures without leaking secrets", () => {
    expect(describeStorageError(new PrivateNetworkError())?.category).toBe("storage_private_address");
    expect(describeStorageError({ message: "invalid_grant", response: { status: 400, data: { error: "invalid_grant" } } })?.category).toBe("storage_auth");
    expect(describeStorageError({ code: "28P01", message: "password authentication failed for user x" })?.category).toBe("storage_auth");
    expect(describeStorageError(new Error("GitHub GET a.md failed (401)"))?.category).toBe("storage_auth");
    expect(describeStorageError(Object.assign(new Error("getaddrinfo ENOTFOUND db"), { code: "ENOTFOUND" }))?.category).toBe("storage_unreachable");
    expect(describeStorageError(new Error("something odd"))).toBeNull();
  });
});
