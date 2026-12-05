/**
 * Migrate a Satchel from Google Sheets to Postgres, or export any Satchel to
 * portable Markdown + JSONL files.
 *
 * Usage:
 *   # Sheets -> Postgres
 *   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... GOOGLE_REFRESH_TOKEN=... \
 *     SPREADSHEET_ID=... DATABASE_URL=postgres://... \
 *     npx tsx scripts/migrate.ts sheets-to-postgres
 *
 *   # Export to local Markdown files
 *   DATABASE_URL=postgres://... npx tsx scripts/migrate.ts export ./satchel-backup
 */
import { auth as googleAuth } from "@googleapis/sheets";
import { exportFiles, GoogleSheetsClient, migrate, PostgresAdapter, SheetsAdapter, writeBundle } from "../src/index.js";

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Set ${name} in your environment`);
  return v;
}

function openSheets(): SheetsAdapter {
  const oauth = new googleAuth.OAuth2(need("GOOGLE_CLIENT_ID"), need("GOOGLE_CLIENT_SECRET"));
  oauth.setCredentials({ refresh_token: need("GOOGLE_REFRESH_TOKEN") });
  return new SheetsAdapter(new GoogleSheetsClient(oauth, need("SPREADSHEET_ID")));
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "sheets-to-postgres") {
    const from = openSheets();
    const to = new PostgresAdapter({ connection: need("DATABASE_URL"), schema: process.env.SATCHEL_SCHEMA });
    try {
      await migrate(from, to);
      const records = await to.list();
      const log = await to.readLog();
      console.log(`Migrated ${records.length} records and ${log.length} log entries to Postgres.`);
    } finally {
      await to.close();
    }
    return;
  }

  if (cmd === "export") {
    const outDir = arg || "./satchel-export";
    if (process.env.DATABASE_URL) {
      const pg = new PostgresAdapter({ connection: process.env.DATABASE_URL, schema: process.env.SATCHEL_SCHEMA });
      try {
        await writeBundle(outDir, await exportFiles(pg));
        console.log(`Exported Postgres Satchel to ${outDir}`);
      } finally {
        await pg.close();
      }
      return;
    }
    const sheets = openSheets();
    await writeBundle(outDir, await exportFiles(sheets));
    console.log(`Exported Google Sheets Satchel to ${outDir}`);
    return;
  }

  console.log(`Usage:
  npx tsx scripts/migrate.ts sheets-to-postgres
  npx tsx scripts/migrate.ts export [output-dir]`);
  process.exit(1);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
