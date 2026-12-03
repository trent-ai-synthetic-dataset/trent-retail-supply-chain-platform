import { fetchWithRetry, type FetchLike, type RetryOptions } from "./http.ts";

export interface DirectusClientOptions {
  url: string;
  token: string;
  batchSize: number;
  fetchImpl?: FetchLike;
  retry?: RetryOptions;
}

export type DirectusFilter = Record<string, unknown>;

export interface ListQuery {
  fields?: string[];
  filter?: DirectusFilter;
  limit?: number;
}

/**
 * Thin wrapper over the Directus items API with a static token.
 *   GET   /items/<collection>?fields=&filter=&limit=-1
 *   POST  /items/<collection>   body: [item, ...]
 *   PATCH /items/<collection>   body: [{ id, ...changes }, ...]
 */
export class DirectusClient {
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: DirectusClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  get batchSize(): number {
    return this.options.batchSize;
  }

  async listItems<T>(collection: string, query: ListQuery = {}): Promise<T[]> {
    const params = new URLSearchParams();
    params.set("limit", String(query.limit ?? -1));
    if (query.fields) params.set("fields", query.fields.join(","));
    if (query.filter) params.set("filter", JSON.stringify(query.filter));
    const data = await this.request<T[]>("GET", `/items/${collection}?${params.toString()}`);
    return data;
  }

  async createItems<T>(collection: string, items: Partial<T>[]): Promise<number> {
    let created = 0;
    for (const batch of chunk(items, this.options.batchSize)) {
      const data = await this.request<T[]>("POST", `/items/${collection}`, batch);
      created += data.length;
    }
    return created;
  }

  async updateItems<T extends { id: number | string }>(collection: string, items: Partial<T>[]): Promise<number> {
    let updated = 0;
    for (const batch of chunk(items, this.options.batchSize)) {
      const data = await this.request<T[]>("PATCH", `/items/${collection}`, batch);
      updated += data.length;
    }
    return updated;
  }

  async health(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.options.url}/server/health`, { method: "GET" });
      return response.ok;
    } catch {
      return false;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.options.token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    const response = await fetchWithRetry(this.fetchImpl, `${this.options.url}${path}`, init, this.options.retry);
    if (response.status === 204) {
      return [] as unknown as T;
    }
    const payload = (await response.json()) as { data: T };
    return payload.data;
  }
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (size <= 0) throw new Error("chunk size must be positive");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
