package com.trentretail.ofbiz

import java.sql.Timestamp

import org.apache.ofbiz.base.util.UtilDateTime
import org.apache.ofbiz.entity.GenericValue
import org.apache.ofbiz.entity.condition.EntityCondition
import org.apache.ofbiz.entity.condition.EntityOperator
import org.apache.ofbiz.service.ServiceUtil

// Services behind the stock-sync REST calls. Kept to reads; writes go through
// the stock OFBiz services so the ECA chain (reservations, ATP) still runs.

static final List SELLABLE_TYPES = ["FINISHED_GOOD", "GOOD"]
static final int DEFAULT_VIEW_SIZE = 500

Map listProducts() {
    int viewSize = parameters.viewSize ?: DEFAULT_VIEW_SIZE
    int viewIndex = parameters.viewIndex ?: 0
    Timestamp now = UtilDateTime.nowTimestamp()

    EntityCondition cond = EntityCondition.makeCondition([
        EntityCondition.makeCondition("productTypeId", EntityOperator.IN, SELLABLE_TYPES),
        EntityCondition.makeCondition("isVirtual", EntityOperator.NOT_EQUAL, "Y"),
        EntityCondition.makeCondition([
            EntityCondition.makeCondition("salesDiscontinuationDate", EntityOperator.EQUALS, null),
            EntityCondition.makeCondition("salesDiscontinuationDate", EntityOperator.GREATER_THAN, now),
        ], EntityOperator.OR),
    ], EntityOperator.AND)

    List<GenericValue> all = from("Product").where(cond).orderBy("productId").queryList()
    int start = viewIndex * viewSize
    List<GenericValue> page = start < all.size() ? all.subList(start, Math.min(start + viewSize, all.size())) : []

    List products = page.collect { GenericValue p ->
        [
            productId: p.productId,
            productName: p.productName,
            internalName: p.internalName,
            primaryProductCategoryId: p.primaryProductCategoryId,
            quantityUomId: p.quantityUomId,
            taxable: p.taxable,
            vatCode: vatCodeFor(p),
            lastUpdatedStamp: p.lastUpdatedStamp?.toString(),
        ]
    }

    Map result = ServiceUtil.returnSuccess()
    result.products = products
    result.totalCount = all.size()
    return result
}

Map listFacilityInventory() {
    String facilityId = parameters.facilityId
    if (!from("Facility").where("facilityId", facilityId).queryOne()) {
        return ServiceUtil.returnError("Unknown facility ${facilityId}")
    }

    Map<String, Map> byProduct = [:]
    from("InventoryItem")
        .where("facilityId", facilityId, "inventoryItemTypeId", "NON_SERIAL_INV_ITEM")
        .queryList()
        .each { GenericValue item ->
            Map row = byProduct.computeIfAbsent(item.productId) { [productId: it, quantityOnHandTotal: 0G, availableToPromiseTotal: 0G] }
            row.quantityOnHandTotal += (item.quantityOnHandTotal ?: 0G)
            row.availableToPromiseTotal += (item.availableToPromiseTotal ?: 0G)
        }

    Map result = ServiceUtil.returnSuccess()
    result.inventory = byProduct.values().sort { it.productId }
    result.asOf = UtilDateTime.nowTimestamp().toInstant().toString()
    return result
}

Map stockSyncPermission() {
    boolean ok = security.hasPermission("TRENT_STOCK_SYNC", userLogin) || security.hasEntityPermission("CATALOG", "_VIEW", userLogin)
    Map result = ServiceUtil.returnSuccess()
    result.hasPermission = ok
    if (!ok) {
        result.failMessage = "Stock sync permission denied"
    }
    return result
}

// VAT code lives on ProductAttribute VAT_CODE (S, R, Z, E). Products without
// one fall back on the taxable flag so the website never shows a blank code.
private String vatCodeFor(GenericValue product) {
    GenericValue attr = from("ProductAttribute")
        .where("productId", product.productId, "attrName", "VAT_CODE")
        .cache()
        .queryOne()
    if (attr?.attrValue) {
        return attr.attrValue
    }
    return product.taxable == "N" ? "Z" : "S"
}
