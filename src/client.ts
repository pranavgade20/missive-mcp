import { setTimeout as sleep } from "node:timers/promises";

type Query = Record<string, string | number | boolean | undefined>;
type ClientOptions = {
  fetch?: typeof fetch;
  minIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export class MissiveClient {
  private queue: Promise<unknown> = Promise.resolve();
  private nextRequestAt = 0;
  private readonly fetcher: typeof fetch;
  private readonly interval: number;
  private readonly timeout: number;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(private readonly token: string, options: ClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.interval = options.minIntervalMs ?? 1000;
    this.timeout = options.timeoutMs ?? 25_000;
    this.wait = options.sleep ?? sleep;
  }

  redact(message: string): string {
    return message.split(this.token).join("[REDACTED]").replace(/missive_pat-[A-Za-z0-9_-]+/g, "[REDACTED]");
  }

  request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, query: Query = {}, body?: unknown): Promise<unknown> {
    // The bearer token must only ever be sent to the public Missive API.
    if (!/^\/[a-z_]+(?:\/[A-Za-z0-9_,+-]+)*$/.test(path)) {
      return Promise.reject(new Error("Invalid Missive API resource path."));
    }
    const run = this.queue.then(() => this.execute(method, path, query, body));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async execute(method: string, path: string, query: Query, body?: unknown): Promise<unknown> {
    const url = new URL(`https://public.missiveapp.com/v1${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    for (let attempt = 0; ; attempt++) {
      const delay = this.nextRequestAt - Date.now();
      if (delay > 5000) {
        throw new Error(`Missive API 429. Rate limited; retry after ${Math.ceil(delay / 1000)} seconds.`);
      }
      if (delay > 0) await this.wait(delay);
      this.nextRequestAt = Date.now() + this.interval;
      let response: Response;
      let text: string;
      try {
        response = await this.fetcher(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(this.timeout),
        });
        text = await response.text();
      } catch (error) {
        const timedOut = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
        throw new Error(timedOut
          ? "Missive request timed out. Writes are not retried; check Missive before repeating a write."
          : "Missive network request failed. Writes are not retried; check Missive before repeating a write.");
      }
      const retryHeader = response.headers.get("retry-after");
      const retrySeconds = retryHeader === null ? 1 : Number(retryHeader);
      const retryMs = Number.isFinite(retrySeconds)
        ? Math.max(0, retrySeconds * 1000)
        : Math.max(0, Date.parse(retryHeader!) - Date.now());
      if (response.status === 429) {
        // Share the cooldown with subsequent calls, including after an error.
        if (Number.isFinite(retryMs)) this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + retryMs);
        if (method === "GET" && attempt === 0 && retryMs <= 5000) continue;
      }
      if (!response.ok) {
        let detail = "";
        try {
          const data = JSON.parse(text);
          detail = typeof data.error?.message === "string" ? data.error.message
            : typeof data.error === "string" ? data.error : typeof data.message === "string" ? data.message : "";
        } catch { /* Do not echo HTML or arbitrary error bodies. */ }
        const hint = response.status === 401 ? " Check your PAT."
          : response.status === 403 ? " Check REST API plan access and resource permissions."
          : response.status === 429 ? ` Rate limited; retry after ${Number.isFinite(retryMs) ? Math.ceil(retryMs / 1000) : "the indicated"} seconds.` : "";
        throw new Error(this.redact(`Missive API ${response.status}.${hint}${detail ? ` ${detail}` : ""}`).slice(0,1500));
      }
      if (!text.trim()) return { success: true, status: response.status };
      try { return JSON.parse(text); }
      catch { throw new Error("Missive returned an invalid JSON response."); }
    }
  }
}
