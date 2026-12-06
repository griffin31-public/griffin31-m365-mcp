export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type GraphVersion = "v1.0" | "beta";
export type Query = Record<string, string | number | boolean | undefined>;

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

export interface RequestOptions {
  version?: GraphVersion;
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal Microsoft Graph client: token per request, retry on throttling, safe paging. */
export class GraphClient {
  constructor(
    private readonly getToken: () => Promise<string>,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
    readonly baseUrl = "https://graph.microsoft.com",
    private readonly maxRetries = 3,
  ) {}

  url(path: string, version: GraphVersion = "v1.0", query?: Query): string {
    if (!path.startsWith("/")) throw new Error("Graph path must start with /");
    const u = new URL(`${this.baseUrl}/${version}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
    return u.toString();
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    return this.send<T>(method, this.url(path, opts.version, opts.query), opts.body, opts.headers);
  }

  private async send<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    if (!url.startsWith(`${this.baseUrl}/`)) throw new Error(`Refused to call a non-Graph URL: ${url}`);
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken();
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": "griffin31-m365-mcp",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < this.maxRetries) {
        const wait = Math.min(Number(res.headers.get("retry-after") ?? 2 ** attempt) || 1, 30);
        await sleep(wait * 1000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        let code: string | undefined;
        let message = text.slice(0, 500);
        try {
          const err = JSON.parse(text).error;
          code = err?.code;
          message = err?.message ?? message;
        } catch {
          /* not JSON */
        }
        throw new GraphError(`Graph ${method} ${new URL(url).pathname} failed: ${res.status}${code ? ` ${code}` : ""}: ${message}`, res.status, code);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  /** Follow @odata.nextLink until maxItems. */
  async list<T = Record<string, unknown>>(
    path: string,
    opts: RequestOptions & { maxItems?: number } = {},
  ): Promise<{ items: T[]; truncated: boolean }> {
    const max = opts.maxItems ?? 100;
    const items: T[] = [];
    let next: string | undefined = this.url(path, opts.version, opts.query);
    while (next && items.length < max) {
      const page: { value?: T[]; "@odata.nextLink"?: string } = await this.send("GET", next, undefined, opts.headers);
      items.push(...(page.value ?? []));
      next = page["@odata.nextLink"];
    }
    return { items: items.slice(0, max), truncated: Boolean(next) || items.length > max };
  }
}
