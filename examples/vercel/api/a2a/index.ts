// A2A JSON-RPC endpoint: POST /api/a2a with `Authorization: Bearer sat1_…`.
import { depsFromEnv, handleA2ARequest, lazyHandler } from "@jeffch4n/satchel-sdk";

const handle = lazyHandler(() => depsFromEnv(), handleA2ARequest);

export const GET = handle;
export const POST = handle;
