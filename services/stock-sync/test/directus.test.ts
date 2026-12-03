import { describe, expect, it, vi } from "vitest";
import { chunk, DirectusClient } from "../src/directus.ts";
import { HttpError } from "../src/http.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("chunk", () => {
  it("splits into batches of the given size", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 2)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow();
  });
});

describe("DirectusClient batching", () => {
  it("sends creates in batches of batchSize with the static token", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (_url, init) => {
      const items = JSON.parse(String(init?.body)) as unknown[];
      return jsonResponse({ data: items.map((_, i) => ({ id: i })) });
    });
    const client = new DirectusClient({ url: "http://directus:8055", token: "tok", batchSize: 3, fetchImpl });

    const created = await client.createItems("products", Array.from({ length: 7 }, (_, i) => ({ sku: `S${i}` })));

    expect(created).toBe(7);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const sizes = fetchImpl.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as unknown[]).length);
    expect(sizes).toEqual([3, 3, 1]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://directus:8055/items/products");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("sends updates as PATCH batches carrying the primary key", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (_url, init) => jsonResponse({ data: JSON.parse(String(init?.body)) }));
    const client = new DirectusClient({ url: "http://directus:8055", token: "tok", batchSize: 2, fetchImpl });

    const updated = await client.updateItems<{ id: number; quantity: number }>("stock_levels", [
      { id: 1, quantity: 5 },
      { id: 2, quantity: 6 },
      { id: 3, quantity: 7 },
    ]);

    expect(updated).toBe(3);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method === "PATCH")).toBe(true);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual([{ id: 3, quantity: 7 }]);
  });

  it("makes no request for an empty batch", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    const client = new DirectusClient({ url: "http://directus:8055", token: "tok", batchSize: 50, fetchImpl });
    expect(await client.createItems("products", [])).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("encodes filter and fields on list calls", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => jsonResponse({ data: [{ id: 1, code: "LS-001" }] }));
    const client = new DirectusClient({ url: "http://directus:8055", token: "tok", batchSize: 50, fetchImpl });

    const rows = await client.listItems("stores", { fields: ["id", "code"], filter: { code: { _eq: "LS-001" } }, limit: 1 });

    expect(rows).toEqual([{ id: 1, code: "LS-001" }]);
    const url = new URL(fetchImpl.mock.calls[0]![0]);
    expect(url.pathname).toBe("/items/stores");
    expect(url.searchParams.get("limit")).toBe("1");
    expect(url.searchParams.get("fields")).toBe("id,code");
    expect(JSON.parse(url.searchParams.get("filter")!)).toEqual({ code: { _eq: "LS-001" } });
  });

  it("retries a 503 and then surfaces a 403 without retrying", async () => {
    const fetchImpl = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ errors: [] }, 503))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ errors: [{ message: "forbidden" }] }, 403));
    const client = new DirectusClient({
      url: "http://directus:8055",
      token: "tok",
      batchSize: 50,
      fetchImpl,
      retry: { retries: 2, sleep: async () => undefined },
    });

    await expect(client.listItems("products")).resolves.toEqual([]);
    await expect(client.listItems("products")).rejects.toBeInstanceOf(HttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
