// End-of-day report columns, EP Kasser display and the default report date.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copenhagenDate,
  DISCREPANCY_COLUMNS,
  discrepancyRowValues,
  epKasserCell,
  FULL_REPORT_COLUMNS,
  fullReportRowValues,
  outstandingBefore,
  type ReportRow,
} from "../src/report/reportRows.ts";

function row(overrides: Partial<ReportRow> = {}): ReportRow {
  return {
    receivingId: 1,
    receivedAt: "2026-11-26T08:00:00.000Z",
    purchaseOrderId: 1,
    poNumber: "PO-1",
    supplier: "Supplier",
    purchaseOrderItemId: 1,
    articleNumber: "ART-1",
    product: "Product",
    quantityOrdered: 10,
    previouslyReceived: 0,
    quantityExpected: 10,
    quantityReceived: 10,
    remainingQuantity: 10,
    difference: 0,
    reasonCode: null,
    actionStatus: null,
    epCount: null,
    ...overrides,
  };
}

const at = (name: (typeof FULL_REPORT_COLUMNS)[number]) => FULL_REPORT_COLUMNS.indexOf(name);
const formatDateTime = (value: string) => `formatted ${value}`;

test("the default report date is the Copenhagen date, not the UTC date", () => {
  // Winter (UTC+1): 23:30 UTC is already the next day in Copenhagen.
  assert.equal(copenhagenDate(new Date("2026-11-25T23:30:00.000Z")), "2026-11-26");
  assert.equal(copenhagenDate(new Date("2026-11-25T22:59:00.000Z")), "2026-11-25");
  // Summer (UTC+2): 22:30 UTC is the next day; 21:59 UTC is not.
  assert.equal(copenhagenDate(new Date("2026-07-01T22:30:00.000Z")), "2026-07-02");
  assert.equal(copenhagenDate(new Date("2026-07-01T21:59:00.000Z")), "2026-07-01");
});

test("an empty EP Kasser is an empty cell; a stored 0 stays 0", () => {
  assert.equal(epKasserCell(null), "");
  assert.equal(epKasserCell(undefined), "");
  assert.equal(epKasserCell(0), 0);
  assert.equal(epKasserCell(3), 3);

  const values = fullReportRowValues(row({ epCount: null }), formatDateTime);
  assert.equal(values[at("EP Kasser")], "");
  assert.ok(!values.some((value) => value === null || value === "null"));
  assert.equal(fullReportRowValues(row({ epCount: 0 }), formatDateTime)[at("EP Kasser")], 0);
});

test("discrepancy columns add up for a second delivery", () => {
  // Ordered 10, 6 delivered earlier, 7 delivered now: 4 outstanding, +3.
  const second = row({
    previouslyReceived: 6,
    quantityExpected: 4,
    remainingQuantity: 4,
    quantityReceived: 7,
    difference: 3,
    reasonCode: "EXTRA PCS",
    actionStatus: "WIN SUPPLIER",
  });
  const values = discrepancyRowValues(second);
  const get = (name: (typeof DISCREPANCY_COLUMNS)[number]) => values[DISCREPANCY_COLUMNS.indexOf(name)];

  assert.deepEqual(
    ["Ordered", "Received Before", "Outstanding Before", "Delivered", "Difference"].map((name) =>
      get(name as (typeof DISCREPANCY_COLUMNS)[number]),
    ),
    [10, 6, 4, 7, 3],
  );
  assert.equal(get("Outstanding Before"), Math.max(Number(get("Ordered")) - Number(get("Received Before")), 0));
  assert.equal(get("Difference"), Number(get("Delivered")) - Number(get("Outstanding Before")));
  assert.equal(get("Reason Code"), "EXTRA PCS");
  assert.equal(get("Action Required"), "WIN SUPPLIER");
});

test("a delivery after the line was fully received is all over-delivery", () => {
  // Ordered 10, 12 delivered earlier: nothing outstanding, 2 more is +2.
  const values = discrepancyRowValues(
    row({ previouslyReceived: 12, quantityExpected: 0, remainingQuantity: 0, quantityReceived: 2, difference: 2 }),
  );
  const get = (name: (typeof DISCREPANCY_COLUMNS)[number]) => values[DISCREPANCY_COLUMNS.indexOf(name)];

  assert.equal(get("Outstanding Before"), 0);
  assert.equal(get("Difference"), 2);
});

test("empty reason and action: blank in Excel, a dash in PDF", () => {
  const short = row({ quantityReceived: 8, difference: -2 });

  assert.equal(discrepancyRowValues(short)[DISCREPANCY_COLUMNS.indexOf("Reason Code")], "");
  assert.equal(discrepancyRowValues(short, "—")[DISCREPANCY_COLUMNS.indexOf("Action Required")], "—");
});

test("an old receiving still displays: old codes, EP Kasser 0, no receivedBy or quantityExpected", () => {
  // Shape of a receiving saved before this change, from an older response
  // without quantityExpected: remainingQuantity (the same value) is used.
  const old = row({
    quantityExpected: undefined,
    remainingQuantity: 5,
    previouslyReceived: 5,
    quantityReceived: 4,
    difference: -1,
    reasonCode: "MISSING_ITEM",
    actionStatus: "FOLLOW_UP",
    epCount: 0,
    receivedBy: null,
  });

  assert.equal(outstandingBefore(old), 5);

  const values = fullReportRowValues(old, formatDateTime);
  assert.equal(values.length, FULL_REPORT_COLUMNS.length);
  assert.equal(values[at("Outstanding Before")], 5);
  assert.equal(values[at("Reason Code")], "MISSING_ITEM");
  assert.equal(values[at("Action Required")], "FOLLOW_UP");
  assert.equal(values[at("EP Kasser")], 0);
  assert.equal(values[at("Received At")], "formatted 2026-11-26T08:00:00.000Z");
});

// ---------- Not received ----------

import {
  DISCREPANCY_NOTE,
  notReceivedLines,
  notReceivedRowValues,
  notReceivedTotals,
  NOT_RECEIVED_COLUMNS,
  NOT_RECEIVED_TITLE,
  summaryTableRows,
  TOTAL_DELIVERED_LABEL,
  TOTAL_DELIVERED_NOTE,
  type NotReceivedLine,
  type ReportResponse,
} from "../src/report/reportRows.ts";

function notReceivedLine(overrides: Partial<NotReceivedLine> = {}): NotReceivedLine {
  return {
    purchaseOrderId: 50,
    poNumber: "TEST-UNDELIVERED-1126",
    supplier: "Test Supplier",
    expectedDeliveryDate: "2026-11-26T00:00:00.000Z",
    purchaseOrderItemId: 501,
    articleNumber: "1005",
    product: "Pink Lady",
    quantityOrdered: 10,
    previouslyReceived: 0,
    quantityExpected: 10,
    ...overrides,
  };
}

function report(overrides: Partial<ReportResponse> = {}): ReportResponse {
  return {
    date: "2026-11-26",
    summary: { totalPurchaseOrders: 0, totalItems: 0, totalDelivered: 0, totalEpKasser: 0, totalDiscrepancies: 0 },
    rows: [],
    ...overrides,
  };
}

const pinkLady = notReceivedLine();
const greenApples = notReceivedLine({ purchaseOrderItemId: 502, articleNumber: "1001", product: "Green Apples", quantityOrdered: 5, quantityExpected: 5 });

test("completely undelivered lines are in the report page data, with Delivered 0 and no codes", () => {
  const lines = notReceivedLines(report({ notReceived: [pinkLady, greenApples] }));

  assert.deepEqual(lines, [pinkLady, greenApples]);
  assert.deepEqual(notReceivedRowValues(pinkLady), ["TEST-UNDELIVERED-1126", "Test Supplier", "1005", "Pink Lady", 10, 0, 10, 0]);
  assert.deepEqual(notReceivedRowValues(greenApples).slice(4), [5, 0, 5, 0]);
  assert.equal(NOT_RECEIVED_COLUMNS.length, notReceivedRowValues(pinkLady).length);
  assert.ok(!NOT_RECEIVED_COLUMNS.some((name) => /reason|action/i.test(name)));
  assert.deepEqual(notReceivedTotals(lines), { lines: 2, outstanding: 15 });
});

test("a line partly received on an earlier day is listed with what is still outstanding", () => {
  const partly = notReceivedLine({ previouslyReceived: 4, quantityExpected: 6 });
  assert.deepEqual(notReceivedRowValues(partly).slice(4), [10, 4, 6, 0]);
});

test("a delivery recorded as 0 is a delivery row and never also a not-received line", () => {
  const zero = row({ purchaseOrderItemId: 501, quantityReceived: 0, difference: -10, reasonCode: "MISSING ITEM", actionStatus: "NOT DELIVERED" });
  // Even if a list ever contained it, the recorded line is left out.
  const lines = notReceivedLines(report({ rows: [zero], notReceived: [pinkLady, greenApples] }));

  assert.deepEqual(lines.map((line) => line.purchaseOrderItemId), [502]);
});

test("an empty or missing not-received list works", () => {
  assert.deepEqual(notReceivedLines(report({ notReceived: [] })), []);
  assert.deepEqual(notReceivedLines(report()), []);
  assert.deepEqual(notReceivedTotals([]), { lines: 0, outstanding: 0 });
});

test("the summary keeps its five figures in order and adds the not-received totals", () => {
  const rows = summaryTableRows(
    report({
      summary: { totalPurchaseOrders: 1, totalItems: 2, totalDelivered: 3, totalEpKasser: 4, totalDiscrepancies: 5 },
      notReceived: [pinkLady, greenApples],
    }),
  );

  assert.deepEqual(rows, [
    ["Total POs", 1],
    ["Total Items", 2],
    ["Total Delivered (all deliveries)", 3],
    ["Total EP Kasser", 4],
    ["Total Discrepancies", 5],
    ["Total Expected, Not Entered Lines", 2],
    ["Total Expected, Not Entered Outstanding Qty", 15],
  ]);
});

test("labels separate historical delivery discrepancies from what is outstanding now", () => {
  assert.equal(NOT_RECEIVED_TITLE, "Expected, Not Entered");
  assert.equal(
    DISCREPANCY_NOTE,
    "Discrepancies record differences at the time of each delivery. They do not necessarily represent the quantity currently outstanding.",
  );
  assert.equal(TOTAL_DELIVERED_LABEL, "Total Delivered (all deliveries)");
  assert.match(TOTAL_DELIVERED_NOTE, /including deliveries without a discrepancy/);
  // Delivery rows show outstanding before the delivery; the not-received
  // list shows what is outstanding now.
  assert.ok(DISCREPANCY_COLUMNS.includes("Outstanding Before"));
  assert.ok(NOT_RECEIVED_COLUMNS.includes("Outstanding Now"));
  assert.ok(!(NOT_RECEIVED_COLUMNS as readonly string[]).includes("Outstanding"));
});

// ---------- Delivery history of lines with a discrepancy ----------

import {
  deliveryHistoryRows,
  deliveryHistoryRowValues,
  deliveryResult,
  DELIVERY_HISTORY_COLUMNS,
  isDiscrepancy,
  lineResults,
} from "../src/report/reportRows.ts";

// PO 200264 as the API returns it: 40 ordered, 35 delivered (-5), then 5.
const po200264 = {
  purchaseOrderId: 264,
  poNumber: "200264",
  purchaseOrderItemId: 14,
  articleNumber: "1005",
  product: "Pink Lady",
  quantityOrdered: 40,
};
const firstDelivery = row({ ...po200264, receivingId: 31, previouslyReceived: 0, quantityExpected: 40, remainingQuantity: 40, quantityReceived: 35, difference: -5, totalReceived: 35, totalDifference: -5, reasonCode: "LESS PCS IN BOX", actionStatus: "DELIVERED LESS" });
const secondDelivery = row({ ...po200264, receivingId: 32, previouslyReceived: 35, quantityExpected: 5, remainingQuantity: 5, quantityReceived: 5, difference: 0, totalReceived: 40, totalDifference: 0 });

test("PO 200264: both deliveries are shown, the zero-difference one included, and only one is a discrepancy", () => {
  const history = deliveryHistoryRows({ rows: [firstDelivery, secondDelivery] });

  assert.deepEqual(history, [firstDelivery, secondDelivery]);
  assert.equal(history.filter(isDiscrepancy).length, 1);

  const at = (name: (typeof DELIVERY_HISTORY_COLUMNS)[number]) => DELIVERY_HISTORY_COLUMNS.indexOf(name);
  const pick = (values: unknown[]) =>
    (["Ordered", "Received Before", "Outstanding Before", "Delivered", "Difference", "Delivery Result"] as const).map((name) => values[at(name)]);

  assert.deepEqual(pick(deliveryHistoryRowValues(firstDelivery)), [40, 0, 40, 35, -5, "Short delivery"]);
  assert.deepEqual(pick(deliveryHistoryRowValues(secondDelivery)), [40, 35, 5, 5, 0, "Completed outstanding"]);
});

test("PO 200264: the line result is ordered 40, received 40, outstanding 0, difference 0", () => {
  assert.deepEqual(lineResults([firstDelivery, secondDelivery]), [
    {
      poNumber: "200264",
      supplier: "Supplier",
      articleNumber: "1005",
      product: "Pink Lady",
      quantityOrdered: 40,
      totalReceived: 40,
      finalOutstanding: 0,
      finalDifference: 0,
    },
  ]);
  // Rows in any order: the result comes from the last saved delivery.
  assert.equal(lineResults([secondDelivery, firstDelivery])[0].totalReceived, 40);
});

test("lines without any discrepancy that day stay out of the delivery history; order is PO, line, save order", () => {
  const unrelated = row({ receivingId: 30, poNumber: "200100", purchaseOrderItemId: 7, difference: 0 });
  const otherShort = row({ receivingId: 29, poNumber: "200300", purchaseOrderItemId: 9, quantityReceived: 8, difference: -2 });
  const history = deliveryHistoryRows({ rows: [otherShort, secondDelivery, unrelated, firstDelivery] });

  assert.deepEqual(history.map((r) => r.receivingId), [31, 32, 29]);
});

test("delivery results, and a line result without the API's running total", () => {
  assert.equal(deliveryResult(row({ difference: 3, quantityReceived: 13 })), "Over delivery");
  assert.equal(deliveryResult(row({ difference: 0 })), "As expected");
  // Zero difference after an earlier delivery, but the line is still not complete.
  assert.equal(deliveryResult(row({ previouslyReceived: 2, quantityExpected: 3, quantityReceived: 3, difference: 0 })), "As expected");

  const old = row({ ...po200264, receivingId: 32, previouslyReceived: 35, quantityReceived: 3, difference: -2 });
  assert.deepEqual(lineResults([old]).map((r) => [r.totalReceived, r.finalOutstanding, r.finalDifference]), [[38, 2, -2]]);
});
