import type { OfbizInventoryRow, OfbizProduct } from "./ofbiz.ts";

/** Directus `products` row. */
export interface ProductRecord {
  id?: number;
  sku: string;
  name: string;
  category: string | null;
  unit: string;
  vat_code: string;
  status: "active" | "archived";
}

/** Directus `stock_levels` row; store and product are M2O ids. */
export interface StockLevelRecord {
  id?: number;
  store: number;
  product: number;
  quantity: number;
  as_of: string;
}

/** Directus `stores` row, the fields we read. */
export interface StoreRecord {
  id: number;
  code: string;
  status: string;
}

const UNIT_BY_UOM: Record<string, string> = {
  OTH_ea: "each",
  WT_kg: "kg",
  WT_g: "g",
  VLIQ_L: "l",
  VLIQ_ml: "ml",
  OTH_pk: "pack",
};

const VAT_CODES = new Set(["S", "R", "Z", "E"]);

export class MappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MappingError";
  }
}

export function mapProduct(p: OfbizProduct): ProductRecord {
  if (!p.productId || !p.productId.trim()) {
    throw new MappingError("product without productId");
  }
  const name = (p.productName ?? p.internalName ?? "").trim();
  if (!name) {
    throw new MappingError(`product ${p.productId} has no name`);
  }
  const vat = (p.vatCode ?? "").trim().toUpperCase();
  return {
    sku: p.productId.trim(),
    name,
    category: p.primaryProductCategoryId?.trim() || null,
    unit: unitFor(p.quantityUomId),
    vat_code: VAT_CODES.has(vat) ? vat : p.taxable === "N" ? "Z" : "S",
    status: "active",
  };
}

export function unitFor(uomId: string | null | undefined): string {
  if (!uomId) return "each";
  return UNIT_BY_UOM[uomId] ?? uomId.replace(/^[A-Z]+_/, "").toLowerCase();
}

export interface InventoryMapInput {
  rows: OfbizInventoryRow[];
  storeId: number;
  productIdBySku: Map<string, number>;
  asOf: string;
}

export interface InventoryMapResult {
  records: StockLevelRecord[];
  unknownSkus: string[];
}

/**
 * OFBiz reports quantity on hand per product; stores sell from QOH, not ATP,
 * because ATP is reduced by open sales orders that are picked in-store anyway.
 * Negative or non-numeric totals are clamped to 0 so a bad count never shows
 * as minus stock on the shelf-edge app.
 */
export function mapInventory(input: InventoryMapInput): InventoryMapResult {
  const records: StockLevelRecord[] = [];
  const unknownSkus: string[] = [];
  for (const row of input.rows) {
    const productId = input.productIdBySku.get(row.productId);
    if (productId === undefined) {
      unknownSkus.push(row.productId);
      continue;
    }
    const quantity = Number(row.quantityOnHandTotal);
    records.push({
      store: input.storeId,
      product: productId,
      quantity: Number.isFinite(quantity) && quantity > 0 ? Math.round(quantity * 1000) / 1000 : 0,
      as_of: input.asOf,
    });
  }
  return { records, unknownSkus };
}

export interface UpsertPlan<T> {
  creates: T[];
  updates: (T & { id: number })[];
  unchanged: number;
}

/**
 * Splits incoming records into creates and updates against what Directus
 * already holds. `existing` maps natural key -> { id, ...current fields };
 * records whose compared fields already match are left out so a sync of an
 * unchanged catalogue sends nothing.
 */
export function planUpsert<T extends object>(
  incoming: T[],
  existing: Map<string, T & { id: number }>,
  keyOf: (record: T) => string,
  compare: (keyof T)[],
): UpsertPlan<T> {
  const plan: UpsertPlan<T> = { creates: [], updates: [], unchanged: 0 };
  const seen = new Set<string>();
  for (const record of incoming) {
    const key = keyOf(record);
    if (seen.has(key)) continue;
    seen.add(key);
    const current = existing.get(key);
    if (!current) {
      plan.creates.push(record);
      continue;
    }
    const changed = compare.some((field) => current[field] !== record[field]);
    if (changed) {
      plan.updates.push({ ...record, id: current.id });
    } else {
      plan.unchanged += 1;
    }
  }
  return plan;
}
