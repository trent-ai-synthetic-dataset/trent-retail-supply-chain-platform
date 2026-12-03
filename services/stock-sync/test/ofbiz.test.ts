import { describe, expect, it, vi } from "vitest";
import { OfbizClient, OfbizServiceError, unwrap } from "../src/ofbiz.ts";

function envelope(data: unknown, statusCode = 200): Response {
  return new Response(JSON.stringify({ statusCode, statusDescription: statusCode === 200 ? "OK" : "Error", data }), {
    status: statusCode,
    headers: { "content-type": "application/json" },
  });
}

const token = { access_token: "jwt-1", token_type: "Bearer", expires_in: "1800" };

describe("OfbizClient", () => {
  it("fetches a token with Basic auth, then calls services with Bearer and inParams", async () => {
    const fetchImpl = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(envelope(token))
      .mockResolvedValueOnce(envelope({ inventory: [{ productId: "TR-0001", quantityOnHandTotal: 4, availableToPromiseTotal: 4 }], asOf: "t" }));
    const client = new OfbizClient({ baseUrl: "https://ofbiz:8443/", username: "stock-sync", password: "pw", pageSize: 500, fetchImpl });

    const result = await client.listFacilityInventory("LS-001");

    expect(result.inventory).toHaveLength(1);
    const [tokenUrl, tokenInit] = fetchImpl.mock.calls[0]!;
    expect(tokenUrl).toBe("https://ofbiz:8443/rest/auth/token");
    expect(tokenInit?.method).toBe("POST");
    expect((tokenInit?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("stock-sync:pw").toString("base64")}`);

    const [serviceUrl, serviceInit] = fetchImpl.mock.calls[1]!;
    const url = new URL(serviceUrl);
    expect(url.pathname).toBe("/rest/services/trentListFacilityInventory");
    expect(JSON.parse(url.searchParams.get("inParams")!)).toEqual({ facilityId: "LS-001" });
    expect(serviceInit?.method).toBe("GET");
    expect((serviceInit?.headers as Record<string, string>).authorization).toBe("Bearer jwt-1");
  });

  it("reuses the token until it is about to expire", async () => {
    let clock = 0;
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) =>
      url.endsWith("/rest/auth/token") ? envelope(token) : envelope({ inventory: [], asOf: "t" }),
    );
    const client = new OfbizClient({ baseUrl: "https://ofbiz:8443", username: "u", password: "p", pageSize: 500, fetchImpl, now: () => clock });

    await client.listFacilityInventory("LS-001");
    await client.listFacilityInventory("LS-002");
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/rest/auth/token"))).toHaveLength(1);

    clock = 1800 * 1000; // past expiry
    await client.listFacilityInventory("LS-003");
    expect(fetchImpl.mock.calls.filter(([url]) => url.endsWith("/rest/auth/token"))).toHaveLength(2);
  });

  it("pages through products until the last short page", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
      if (url.endsWith("/rest/auth/token")) return envelope(token);
      const { viewIndex } = JSON.parse(new URL(url).searchParams.get("inParams")!) as { viewIndex: number };
      const pages = [
        [{ productId: "A" }, { productId: "B" }],
        [{ productId: "C" }],
      ];
      return envelope({ products: pages[viewIndex] ?? [], totalCount: 3 });
    });
    const client = new OfbizClient({ baseUrl: "https://ofbiz:8443", username: "u", password: "p", pageSize: 2, fetchImpl });

    const products = await client.listProducts();
    expect(products.map((p) => p.productId)).toEqual(["A", "B", "C"]);
    expect(fetchImpl.mock.calls.filter(([url]) => url.includes("trentListProducts"))).toHaveLength(2);
  });

  it("re-authenticates once on a 401 and raises on a service error envelope", async () => {
    const fetchImpl = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(envelope(token))
      .mockResolvedValueOnce(new Response("expired", { status: 401 }))
      .mockResolvedValueOnce(envelope({ ...token, access_token: "jwt-2" }))
      .mockResolvedValueOnce(envelope(undefined, 400));
    const client = new OfbizClient({ baseUrl: "https://ofbiz:8443", username: "u", password: "p", pageSize: 500, fetchImpl });

    await expect(client.listFacilityInventory("NOPE")).rejects.toBeInstanceOf(OfbizServiceError);
    expect((fetchImpl.mock.calls[3]?.[1]?.headers as Record<string, string>).authorization).toBe("Bearer jwt-2");
  });
});

describe("unwrap", () => {
  it("returns data for a 200 envelope and throws otherwise", () => {
    expect(unwrap({ statusCode: 200, statusDescription: "OK", data: { a: 1 } }, "u")).toEqual({ a: 1 });
    expect(() => unwrap({ statusCode: 500, statusDescription: "Error", errorMessage: "boom" }, "u")).toThrow("boom");
    expect(() => unwrap("<html>", "u")).toThrow(/not a service envelope/);
  });
});
