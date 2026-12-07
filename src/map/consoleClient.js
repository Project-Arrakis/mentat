// consoleClient.js -- the only code that talks to the Console, and the only
// code that sees the API key.
//
// Rules (same as consoleAtlas.js): the key goes to the one configured address,
// never along a redirect; errors name the route and status, never headers or
// bodies.

export class ConsoleError extends Error {
  constructor(message, { status = 0, route = "" } = {}) {
    super(message);
    this.name = "ConsoleError";
    this.status = status;
    this.route = route;
  }
}

export function createConsoleClient({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const root = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const headers = (accept) => ({ accept, authorization: `Bearer ${apiKey}` });

  function target(path, query) {
    const url = new URL(path.replace(/^\//, ""), root);
    if (url.origin !== new URL(root).origin) throw new ConsoleError("Refused to leave the Console origin.", { route: path });
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    return url;
  }

  return {
    // extraHeaders: for values that must not sit in the URL (URLs reach logs); the key header cannot be overridden.
    async getJson(path, query, extraHeaders) {
      let response;
      try {
        response = await fetchImpl(target(path, query), {
          method: "GET",
          headers: { ...(extraHeaders || {}), ...headers("application/json") },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (error) {
        throw new ConsoleError(`Console ${path} failed (${error?.name === "TimeoutError" ? "timeout" : "network"}).`, { route: path });
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new ConsoleError(`Console ${path} returned HTTP ${response.status}.`, { status: response.status, route: path });
      }
      try {
        return await response.json();
      } catch {
        throw new ConsoleError(`Console ${path} sent invalid JSON.`, { route: path });
      }
    },

    // Resolves with a Response whose body is the open event stream.
    async openStream(path, { signal } = {}) {
      let response;
      try {
        response = await fetchImpl(target(path), { method: "GET", headers: headers("text/event-stream"), redirect: "error", signal });
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new ConsoleError(`Console ${path} failed (network).`, { route: path });
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel?.().catch(() => {});
        throw new ConsoleError(`Console ${path} returned HTTP ${response.status}.`, { status: response.status, route: path });
      }
      return response;
    }
  };
}
