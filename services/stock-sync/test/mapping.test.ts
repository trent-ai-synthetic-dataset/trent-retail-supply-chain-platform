import { describe, expect, it } from "vitest";
import { mapInventory, mapProduct, MappingError, planUpsert, unitFor } from "../src/mapping.ts";

describe("mapProduct", () => {
  it("maps an OFBiz product to a Directus products row", () => {
    expect(
      mapProduct({
        productId: " TR-0001 ",
        productName: "Semi-skimmed milk 2 pint",
        internalName: "MILK-SS-2PT",
        primaryProductCategoryId: "DAIRY",
        quantityUomId: "OTH_ea",
        taxable: "N",
        vatCode: "z",
      }),
    ).toEqual({
      sku: "TR-0001",
      name: "Semi-skimmed milk 2 pint",
      category: "DAIRY",
      unit: "each",
      vat_code: "Z",
      status: "active",
    });
  });

  it("falls back to internalName and derives the VAT code from taxable", () => {
    const row = mapProduct({ productId: "TR-0002", internalName: "CRISPS-RS", taxable: "Y" });
    expect(row.name).toBe("CRISPS-RS");
    expect(row.vat_code).toBe("S");
    expect(row.category).toBeNull();
  });

  it("ignores a VAT code outside the UK set", () => {
    expect(mapProduct({ productId: "TR-0003", productName: "x", taxable: "N", vatCode: "Q" }).vat_code).toBe("Z");
  });

  it("rejects rows without an id or a name", () => {
    expect(() => mapProduct({ productId: "", productName: "x" })).toThrow(MappingError);
    expect(() => mapProduct({ productId: "TR-0004", productName: "  ", internalName: null })).toThrow(/no name/);
  });
});

describe("unitFor", () => {
  it("maps known OFBiz UOM ids and lowercases the rest", () => {
    expect(unitFor("WT_kg")).toBe("kg");
    expect(unitFor("VLIQ_L")).toBe("l");
    expect(unitFor("OTH_box")).toBe("box");
    expect(unitFor(undefined)).toBe("each");
  });
});

describe("mapInventory", () => {
  const productIdBySku = new Map([
    ["TR-0001", 11],
    ["TR-0002", 12],
  ]);

  it("maps quantity on hand per product to stock_levels rows", () => {
    const { records, unknownSkus } = mapInventory({
      rows: [
        { productId: "TR-0001", quantityOnHandTotal: "42.5", availableToPromiseTotal: "40" },
        { productId: "TR-0002", quantityOnHandTotal: 7, availableToPromiseTotal: 7 },
      ],
      storeId: 3,
      productIdBySku,
      asOf: "2026-03-01T06:00:00Z",
    });
    expect(unknownSkus).toEqual([]);
    expect(records).toEqual([
      { store: 3, product: 11, quantity: 42.5, as_of: "2026-03-01T06:00:00Z" },
      { store: 3, product: 12, quantity: 7, as_of: "2026-03-01T06:00:00Z" },
    ]);
  });

  it("clamps negative and non-numeric totals to zero and reports unknown SKUs", () => {
    const { records, unknownSkus } = mapInventory({
      rows: [
        { productId: "TR-0001", quantityOnHandTotal: -3, availableToPromiseTotal: 0 },
        { productId: "TR-0002", quantityOnHandTotal: "n/a", availableToPromiseTotal: 0 },
        { productId: "TR-9999", quantityOnHandTotal: 1, availableToPromiseTotal: 1 },
      ],
      storeId: 3,
      productIdBySku,
      asOf: "2026-03-01T06:00:00Z",
    });
    expect(records.map((r) => r.quantity)).toEqual([0, 0]);
    expect(unknownSkus).toEqual(["TR-9999"]);
  });
});

describe("planUpsert", () => {
  type Row = { sku: string; name: string; unit: string };
  const existing = new Map<string, Row & { id: number }>([
    ["A", { id: 1, sku: "A", name: "Apples", unit: "kg" }],
    ["B", { id: 2, sku: "B", name: "Bread", unit: "each" }],
  ]);

  it("splits creates, changed updates and unchanged rows", () => {
    const plan = planUpsert<Row>(
      [
        { sku: "A", name: "Apples", unit: "kg" },
        { sku: "B", name: "Bread, white", unit: "each" },
        { sku: "C", name: "Carrots", unit: "kg" },
      ],
      existing,
      (r) => r.sku,
      ["name", "unit"],
    );
    expect(plan.creates).toEqual([{ sku: "C", name: "Carrots", unit: "kg" }]);
    expect(plan.updates).toEqual([{ id: 2, sku: "B", name: "Bread, white", unit: "each" }]);
    expect(plan.unchanged).toBe(1);
  });

  it("takes the first of duplicate keys in one run", () => {
    const plan = planUpsert<Row>(
      [
        { sku: "C", name: "Carrots", unit: "kg" },
        { sku: "C", name: "Carrots (dup)", unit: "kg" },
      ],
      existing,
      (r) => r.sku,
      ["name"],
    );
    expect(plan.creates).toHaveLength(1);
    expect(plan.creates[0]?.name).toBe("Carrots");
  });
});
