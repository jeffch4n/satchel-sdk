// Storage change notifications: POST /api/hooks/sath1_… from Google Drive or
// the Postgres trigger. Satchel makes these URLs itself; see docs/A2A.md.
import { depsFromEnv, handleStorageHook, lazyHandler } from "@jeffch4n/satchel-sdk";

export const POST = lazyHandler(() => depsFromEnv(), handleStorageHook);
