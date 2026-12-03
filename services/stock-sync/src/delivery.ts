import type { FastifyBaseLogger } from "fastify";
import type { DirectusClient } from "./directus.ts";
import type { StockLevelRecord, StoreRecord } from "./mapping.ts";

/** Delivery notice as the depot WMS posts it. */
export interface DeliveryNotice {
  notice_id: string;
  depot: "leeds" | "bristol" | "glasgow";
  store_code: string;
  delivered_at: string;
  lines: { sku: string; quantity: number }[];
}

export const deliveryNoticeSchema = {
  type: "object",
  required: ["notice_id", "depot", "store_code", "delivered_at", "lines"],
  additionalProperties: false,
  properties: {
    notice_id: { type: "string", minLength: 1, maxLength: 64 },
    depot: { type: "string", enum: ["leeds", "bristol", "glasgow"] },
    store_code: { type: "string", minLength: 1, maxLength: 16 },
    delivered_at: { type: "string", format: "date-time" },
    lines: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["sku", "quantity"],
        additionalProperties: false,
        properties: {
          sku: { type: "string", minLength: 1, maxLength: 32 },
          quantity: { type: "number", exclusiveMinimum: 0 },
        },
      },
    },
  },
} as const;

export type DeliveryOutcome =
  | { status: "applied"; created: number; updated: number; unknownSkus: string[] }
  | { status: "duplicate" }
  | { status: "unknown_store" };

interface DeliveryNoticeRecord {
  id?: number;
  notice_id: string;
  depot: string;
  store: number;
  delivered_at: string;
  line_count: number;
}

/** Sums quantities per SKU so a notice with the same SKU on two lines counts once each. */
export function totalsBySku(lines: DeliveryNotice["lines"]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const line of lines) {
    totals.set(line.sku, (totals.get(line.sku) ?? 0) + line.quantity);
  }
  return totals;
}

export class DeliveryHandler {
  constructor(
    private readonly directus: DirectusClient,
    private readonly log: FastifyBaseLogger,
  ) {}

  async apply(notice: DeliveryNotice): Promise<DeliveryOutcome> {
    const seen = await this.directus.listItems<{ id: number }>("delivery_notices", {
      fields: ["id"],
      filter: { notice_id: { _eq: notice.notice_id } },
      limit: 1,
    });
    if (seen.length > 0) {
      return { status: "duplicate" };
    }

    const stores = await this.directus.listItems<StoreRecord>("stores", {
      fields: ["id", "code", "status"],
      filter: { code: { _eq: notice.store_code } },
      limit: 1,
    });
    const store = stores[0];
    if (!store) {
      return { status: "unknown_store" };
    }

    const totals = totalsBySku(notice.lines);
    const skus = [...totals.keys()];
    const products = await this.directus.listItems<{ id: number; sku: string }>("products", {
      fields: ["id", "sku"],
      filter: { sku: { _in: skus } },
    });
    const productIdBySku = new Map(products.map((p) => [p.sku, p.id]));
    const unknownSkus = skus.filter((sku) => !productIdBySku.has(sku));

    const knownProductIds = [...productIdBySku.values()];
    const existing = knownProductIds.length
      ? await this.directus.listItems<StockLevelRecord & { id: number }>("stock_levels", {
          fields: ["id", "store", "product", "quantity"],
          filter: { _and: [{ store: { _eq: store.id } }, { product: { _in: knownProductIds } }] },
        })
      : [];
    const existingByProduct = new Map(existing.map((s) => [s.product, s]));

    const creates: StockLevelRecord[] = [];
    const updates: (StockLevelRecord & { id: number })[] = [];
    for (const [sku, qty] of totals) {
      const productId = productIdBySku.get(sku);
      if (productId === undefined) continue;
      const current = existingByProduct.get(productId);
      if (current) {
        updates.push({ ...current, quantity: round3(current.quantity + qty), as_of: notice.delivered_at });
      } else {
        creates.push({ store: store.id, product: productId, quantity: round3(qty), as_of: notice.delivered_at });
      }
    }

    const created = await this.directus.createItems<StockLevelRecord>("stock_levels", creates);
    const updated = await this.directus.updateItems<StockLevelRecord & { id: number }>("stock_levels", updates);

    // Recorded last so a failure above lets the depot retry the whole notice.
    await this.directus.createItems<DeliveryNoticeRecord>("delivery_notices", [
      {
        notice_id: notice.notice_id,
        depot: notice.depot,
        store: store.id,
        delivered_at: notice.delivered_at,
        line_count: notice.lines.length,
      },
    ]);

    if (unknownSkus.length > 0) {
      this.log.warn({ noticeId: notice.notice_id, unknownSkus }, "delivery lines for SKUs not in Directus");
    }
    return { status: "applied", created, updated, unknownSkus };
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
