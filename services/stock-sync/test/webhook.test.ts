import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { DirectusClient } from "../src/directus.ts";
import { DeliveryHandler, totalsBySku, type DeliveryNotice } from "../src/delivery.ts";
import { buildServer } from "../src/server.ts";
import { sign } from "../src/signature.ts";

const secret = "wms-shared-secret";

function notice(overrides: Partial<DeliveryNotice> = {}): DeliveryNotice {
  return {
    notice_id: "DN-LEEDS-000123",
    depot: "leeds",
    store_code: "LS-001",
    delivered_at: "2026-03-01T05:30:00Z",
    lines: [
      { sku: "TR-0001", quantity: 24 },
      { sku: "TR-0002", quantity: 6 },
    ],
    ...overrides,
  };
}

/** In-memory stand-in for the four Directus calls the handler makes. */
function fakeDirectus() {
  const stockLevels = [{ id: 10, store: 1, product: 11, quantity: 3 }];
  const seenNotices: string[] = [];
  const created: Record<string, unknown[]> = {};
  const updated: Record<string, unknown[]> = {};
  const client = {
    health: vi.fn(async () => true),
    listItems: vi.fn(async (collection: string, query?: { filter?: Record<string, unknown> }) => {
      switch (collection) {
        case "delivery_notices": {
          const wanted = (query?.filter as { notice_id: { _eq: string } }).notice_id._eq;
          return seenNotices.includes(wanted) ? [{ id: 1 }] : [];
        }
        case "stores":
          return (query?.filter as { code: { _eq: string } }).code._eq === "LS-001" ? [{ id: 1, code: "LS-001", status: "open" }] : [];
        case "products":
          return [
            { id: 11, sku: "TR-0001" },
            { id: 12, sku: "TR-0002" },
          ];
        case "stock_levels":
          return stockLevels;
        default:
          return [];
      }
    }),
    createItems: vi.fn(async (collection: string, items: unknown[]) => {
      (created[collection] ??= []).push(...items);
      if (collection === "delivery_notices") seenNotices.push((items[0] as { notice_id: string }).notice_id);
      return items.length;
    }),
    updateItems: vi.fn(async (collection: string, items: unknown[]) => {
      (updated[collection] ??= []).push(...items);
      return items.length;
    }),
  };
  return { client: client as unknown as DirectusClient, created, updated };
}

describe("totalsBySku", () => {
  it("adds repeated SKUs", () => {
    expect([...totalsBySku([{ sku: "A", quantity: 1 }, { sku: "A", quantity: 2.5 }, { sku: "B", quantity: 1 }])]).toEqual([
      ["A", 3.5],
      ["B", 1],
    ]);
  });
});

describe("POST /webhooks/delivery-notice", () => {
  let app: FastifyInstance;
  let fake: ReturnType<typeof fakeDirectus>;
  const now = Date.UTC(2026, 2, 1, 5, 31, 0);

  beforeEach(async () => {
    fake = fakeDirectus();
    app = buildServer({
      config: { environment: "test", logLevel: "silent", deliveryWebhookSecret: secret },
      directus: fake.client,
      delivery: new DeliveryHandler(fake.client, { warn() {}, info() {}, error() {} } as never),
      syncState: { running: false, last: undefined, lastError: undefined, runNow: async () => { throw new Error("not in test"); } },
      logger: false,
      now: () => now,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  function signed(body: string, ts = String(Math.floor(now / 1000))) {
    return { "content-type": "application/json", "x-depot-timestamp": ts, "x-depot-signature": sign(secret, ts, body) };
  }

  it("applies a signed notice: adds to existing stock, creates missing rows, records the notice", async () => {
    const body = JSON.stringify(notice());
    const response = await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers: signed(body), payload: body });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "applied", created: 1, updated: 1, unknownSkus: [] });
    expect(fake.updated.stock_levels).toEqual([{ id: 10, store: 1, product: 11, quantity: 27, as_of: "2026-03-01T05:30:00Z" }]);
    expect(fake.created.stock_levels).toEqual([{ store: 1, product: 12, quantity: 6, as_of: "2026-03-01T05:30:00Z" }]);
    expect(fake.created.delivery_notices).toEqual([
      { notice_id: "DN-LEEDS-000123", depot: "leeds", store: 1, delivered_at: "2026-03-01T05:30:00Z", line_count: 2 },
    ]);
  });

  it("answers duplicate for a replayed notice without touching stock", async () => {
    const body = JSON.stringify(notice());
    await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers: signed(body), payload: body });
    const replay = await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers: signed(body), payload: body });

    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ status: "duplicate", notice_id: "DN-LEEDS-000123" });
    expect(fake.updated.stock_levels).toHaveLength(1);
  });

  it("rejects a bad signature with 401 and does not read Directus", async () => {
    const body = JSON.stringify(notice());
    const headers = { ...signed(body), "x-depot-signature": sign("wrong", String(Math.floor(now / 1000)), body) };
    const response = await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers, payload: body });

    expect(response.statusCode).toBe(401);
    expect(fake.client.listItems).not.toHaveBeenCalled();
  });

  it("rejects a body that fails the schema with 400", async () => {
    const body = JSON.stringify({ ...notice(), lines: [] });
    const response = await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers: signed(body), payload: body });
    expect(response.statusCode).toBe(400);
  });

  it("answers 422 for a store Directus does not know", async () => {
    const body = JSON.stringify(notice({ store_code: "XX-999" }));
    const response = await app.inject({ method: "POST", url: "/webhooks/delivery-notice", headers: signed(body), payload: body });
    expect(response.statusCode).toBe(422);
  });

  it("reports health with the last sync state", async () => {
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ok", directus: "up", sync: { running: false, lastFinishedAt: null } });
  });
});
