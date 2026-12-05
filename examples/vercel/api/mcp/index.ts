// MCP endpoint: POST /api/mcp with `Authorization: Bearer sat1_…`.
import { depsFromEnv, handleMcpRequest, lazyHandler } from "@jeffch4n/satchel-sdk";

const handle = lazyHandler(() => depsFromEnv(), handleMcpRequest);

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
