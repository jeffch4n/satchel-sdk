/**
 * Build a request handler's dependencies on first use, so a missing setting
 * answers with a clear 503 instead of crashing the function at load.
 */
export function lazyHandler<D>(
  makeDeps: () => D,
  handle: (req: Request, deps: D) => Promise<Response>,
): (req: Request) => Promise<Response> {
  let deps: D | undefined;
  return async (req) => {
    try {
      deps ??= makeDeps();
    } catch (err) {
      return new Response(
        JSON.stringify({ error: "Satchel is not configured yet", detail: (err as Error).message }),
        { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
    return handle(req, deps);
  };
}
