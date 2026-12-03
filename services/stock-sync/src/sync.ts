import type { FastifyBaseLogger } from "fastify";
import type { DirectusClient } from "./directus.ts";
import type { OfbizClient } from "./ofbiz.ts";
import {
  mapInventory,
  mapProduct,
  MappingError,
  planUpsert,
  type ProductRecord,
  type StockLevelRecord,
  type StoreRecord,
} from "./mapping.ts";

export interface SyncSummary {
  startedAt: string;
  finishedAt: string;
  products: { created: number; updated: number; unchanged: number; skipped: number };
  stores: number;
  stockLevels: { created: number; updated: number; unchanged: number; unknownSkus: number };
  storeErrors: string[];
}

export class StockSync {
  constructor(
    private readonly ofbiz: OfbizClient,
    private readonly directus: DirectusClient,
    private readonly log: FastifyBaseLogger,
  ) {}

  async run(): Promise<SyncSummary> {
    const startedAt = new Date().toISOString();
    const products = await this.syncProducts();
    const productIdBySku = await this.loadProductIds();
    const stores = await this.directus.listItems<StoreRecord>("stores", {
      fields: ["id", "code", "status"],
      filter: { status: { _in: ["open", "opening"] } },
    });

    const stockLevels = { created: 0, updated: 0, unchanged: 0, unknownSkus: 0 };
    const storeErrors: string[] = [];
    for (const store of stores) {
      try {
        const result = await this.syncStoreStock(store, productIdBySku);
        stockLevels.created += result.created;
        stockLevels.updated += result.updated;
        stockLevels.unchanged += result.unchanged;
        stockLevels.unknownSkus += result.unknownSkus;
      } catch (error) {
        // One store's bad day should not stop the other 119.
        storeErrors.push(store.code);
        this.log.error({ store: store.code, err: error }, "store stock sync failed");
      }
    }

    const summary: SyncSummary = {
      startedAt,
      finishedAt: new Date().toISOString(),
      products,
      stores: stores.length,
      stockLevels,
      storeErrors,
    };
    this.log.info(summary, "stock sync finished");
    return summary;
  }

  private async syncProducts(): Promise<SyncSummary["products"]> {
    const raw = await this.ofbiz.listProducts();
    const mapped: ProductRecord[] = [];
    let skipped = 0;
    for (const row of raw) {
      try {
        mapped.push(mapProduct(row));
      } catch (error) {
        if (error instanceof MappingError) {
          skipped += 1;
          this.log.warn({ sku: row.productId, reason: error.message }, "product skipped");
          continue;
        }
        throw error;
      }
    }

    const existing = await this.directus.listItems<ProductRecord & { id: number }>("products", {
      fields: ["id", "sku", "name", "category", "unit", "vat_code", "status"],
    });
    const bySku = new Map(existing.map((p) => [p.sku, p]));
    const plan = planUpsert(mapped, bySku, (p) => p.sku, ["name", "category", "unit", "vat_code", "status"]);

    const created = await this.directus.createItems<ProductRecord>("products", plan.creates);
    const updated = await this.directus.updateItems<ProductRecord & { id: number }>("products", plan.updates);
    return { created, updated, unchanged: plan.unchanged, skipped };
  }

  private async loadProductIds(): Promise<Map<string, number>> {
    const rows = await this.directus.listItems<{ id: number; sku: string }>("products", { fields: ["id", "sku"] });
    return new Map(rows.map((r) => [r.sku, r.id]));
  }

  private async syncStoreStock(store: StoreRecord, productIdBySku: Map<string, number>) {
    const { inventory, asOf } = await this.ofbiz.listFacilityInventory(store.code);
    const { records, unknownSkus } = mapInventory({ rows: inventory, storeId: store.id, productIdBySku, asOf });
    if (unknownSkus.length > 0) {
      this.log.warn({ store: store.code, count: unknownSkus.length, sample: unknownSkus.slice(0, 5) }, "inventory rows for unknown SKUs");
    }

    const existing = await this.directus.listItems<StockLevelRecord & { id: number }>("stock_levels", {
      fields: ["id", "store", "product", "quantity", "as_of"],
      filter: { store: { _eq: store.id } },
    });
    const byProduct = new Map(existing.map((s) => [String(s.product), s]));
    const plan = planUpsert(records, byProduct, (s) => String(s.product), ["quantity"]);

    const created = await this.directus.createItems<StockLevelRecord>("stock_levels", plan.creates);
    const updated = await this.directus.updateItems<StockLevelRecord & { id: number }>("stock_levels", plan.updates);
    return { created, updated, unchanged: plan.unchanged, unknownSkus: unknownSkus.length };
  }
}
