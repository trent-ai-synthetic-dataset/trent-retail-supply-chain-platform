import { Agent } from "undici";
import { fetchWithRetry, HttpError, type FetchLike, type RetryOptions } from "./http.ts";

/** Raw product row as trentListProducts returns it. */
export interface OfbizProduct {
  productId: string;
  productName?: string | null;
  internalName?: string | null;
  primaryProductCategoryId?: string | null;
  quantityUomId?: string | null;
  taxable?: string | null;
  vatCode?: string | null;
  lastUpdatedStamp?: string | null;
}

/** Raw inventory row as trentListFacilityInventory returns it. */
export interface OfbizInventoryRow {
  productId: string;
  quantityOnHandTotal: number | string;
  availableToPromiseTotal: number | string;
}

interface OfbizEnvelope<T> {
  statusCode: number;
  statusDescription: string;
  successMessage?: string;
  errorMessage?: string;
  data?: T;
}

interface TokenData {
  access_token: string;
  token_type: string;
  expires_in: string | number;
}

export interface OfbizClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  pageSize: number;
  rejectUnauthorized?: boolean;
  fetchImpl?: FetchLike;
  retry?: RetryOptions;
  now?: () => number;
}

/**
 * Client for the OFBiz rest-api plugin.
 *   POST /rest/auth/token            Basic auth -> JWT
 *   GET  /rest/services/<name>?inParams=<json>   export="true" services
 * The token is cached and refreshed a minute before it expires, and once on a
 * 401 in case OFBiz was restarted with a new signing key.
 */
export class OfbizClient {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | undefined;

  private readonly baseUrl: string;

  constructor(private readonly options: OfbizClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.now = options.now ?? Date.now;
    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    } else if (options.rejectUnauthorized === false) {
      // OFBiz ships a self-signed cert on 8443 and we only talk to it on the
      // compose network.
      const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
      this.fetchImpl = (url, init) => fetch(url, { ...init, dispatcher } as unknown as RequestInit);
    } else {
      this.fetchImpl = (url, init) => fetch(url, init);
    }
  }

  async listProducts(): Promise<OfbizProduct[]> {
    const all: OfbizProduct[] = [];
    for (let viewIndex = 0; ; viewIndex += 1) {
      const page = await this.callGet<{ products: OfbizProduct[]; totalCount: number }>(
        "trentListProducts",
        { viewIndex, viewSize: this.options.pageSize },
      );
      all.push(...page.products);
      if (page.products.length < this.options.pageSize || all.length >= page.totalCount) {
        return all;
      }
    }
  }

  async listFacilityInventory(facilityId: string): Promise<{ inventory: OfbizInventoryRow[]; asOf: string }> {
    return this.callGet("trentListFacilityInventory", { facilityId });
  }

  async callGet<T>(serviceName: string, inParams: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}/rest/services/${encodeURIComponent(serviceName)}?inParams=${encodeURIComponent(JSON.stringify(inParams))}`;
    return this.authed<T>(url, { method: "GET" });
  }

  async callPost<T>(serviceName: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}/rest/services/${encodeURIComponent(serviceName)}`;
    return this.authed<T>(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async authed<T>(url: string, init: RequestInit, retryOn401 = true): Promise<T> {
    const token = await this.getToken();
    try {
      const response = await fetchWithRetry(
        this.fetchImpl,
        url,
        { ...init, headers: { accept: "application/json", ...(init.headers ?? {}), authorization: `Bearer ${token}` } },
        this.options.retry,
      );
      return unwrap<T>(await response.json(), url);
    } catch (error) {
      if (retryOn401 && error instanceof HttpError && error.status === 401) {
        this.token = undefined;
        return this.authed<T>(url, init, false);
      }
      throw toServiceError(error);
    }
  }

  private async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.now()) {
      return this.token.value;
    }
    const basic = Buffer.from(`${this.options.username}:${this.options.password}`).toString("base64");
    const url = `${this.baseUrl}/rest/auth/token`;
    const response = await fetchWithRetry(
      this.fetchImpl,
      url,
      { method: "POST", headers: { accept: "application/json", authorization: `Basic ${basic}` } },
      this.options.retry,
    );
    const data = unwrap<TokenData>(await response.json(), url);
    const ttlSeconds = Number(data.expires_in) || 1800;
    this.token = { value: data.access_token, expiresAt: this.now() + ttlSeconds * 1000 };
    return this.token.value;
  }
}

export class OfbizServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly url: string,
    message: string,
  ) {
    super(message);
    this.name = "OfbizServiceError";
  }
}

/** OFBiz answers service failures with a 4xx/5xx carrying the same envelope; surface its message. */
function toServiceError(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  try {
    const envelope = JSON.parse(error.body) as OfbizEnvelope<unknown>;
    if (typeof envelope?.statusCode === "number") {
      return new OfbizServiceError(envelope.statusCode, error.url, envelope.errorMessage ?? envelope.statusDescription ?? error.message);
    }
  } catch {
    // not JSON: keep the HttpError
  }
  return error;
}

export function unwrap<T>(payload: unknown, url: string): T {
  const envelope = payload as OfbizEnvelope<T>;
  if (!envelope || typeof envelope.statusCode !== "number") {
    throw new OfbizServiceError(0, url, "OFBiz response is not a service envelope");
  }
  if (envelope.statusCode >= 400 || envelope.data === undefined) {
    throw new OfbizServiceError(
      envelope.statusCode,
      url,
      envelope.errorMessage ?? envelope.statusDescription ?? "OFBiz service failed",
    );
  }
  return envelope.data;
}
