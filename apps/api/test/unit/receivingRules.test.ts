// Receiving business rules, without a database: quantity maths, line
// validation (reason and action codes) and the Copenhagen report day.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deliveryFigures,
  deliveryFiguresByItem,
  outstandingQuantity,
} from "../../src/receiving/quantities.ts";
import {
  ACTION_CODES,
  MAX_QUANTITY,
  OVER_DELIVERY_REASON_CODES,
  parseEpCount,
  REASON_CODES,
  SHORT_DELIVERY_REASON_CODES,
  validateReceivingLine,
} from "../../src/receiving/rules.ts";
import { warehouseDate, warehouseDayRange } from "../../src/receiving/warehouseDay.ts";

// ---------- Quantities ----------

test("outstanding is ordered minus received so far, never below 0", () => {
  assert.equal(outstandingQuantity(100, 0), 100);
  assert.equal(outstandingQuantity(100, 60), 40);
  assert.equal(outstandingQuantity(100, 100), 0);
  assert.equal(outstandingQuantity(100, 120), 0);
});

test("first delivery: difference is delivered minus ordered", () => {
  assert.deepEqual(deliveryFigures({ quantityOrdered: 100, previouslyReceived: 0, quantityReceived: 60 }), {
    quantityExpected: 100,
    difference: -40,
    previouslyReceived: 0,
    totalReceived: 60,
    totalDifference: -40,
    remainingQuantity: 40,
  });
});

test("second delivery: difference uses what was outstanding, totals use the original order", () => {
  // 100 ordered, 60 already received, the remaining 40 arrive: no discrepancy.
  const complete = deliveryFigures({ quantityOrdered: 100, previouslyReceived: 60, quantityReceived: 40 });
  assert.equal(complete.quantityExpected, 40);
  assert.equal(complete.difference, 0);
  assert.equal(complete.totalReceived, 100);
  assert.equal(complete.totalDifference, 0);
  assert.equal(complete.remainingQuantity, 0);

  // 45 arrive instead: 5 over on this delivery and on the line.
  const over = deliveryFigures({ quantityOrdered: 100, previouslyReceived: 60, quantityReceived: 45 });
  assert.equal(over.difference, 5);
  assert.equal(over.totalDifference, 5);
  assert.equal(over.remainingQuantity, 0);
});

test("zero delivered is a real delivery with a full shortage", () => {
  const zero = deliveryFigures({ quantityOrdered: 10, previouslyReceived: 0, quantityReceived: 0 });
  assert.equal(zero.difference, -10);
  assert.equal(zero.totalReceived, 0);
  assert.equal(zero.remainingQuantity, 10);
});

test("a stored quantityExpected is used instead of being recalculated", () => {
  const figures = deliveryFigures({
    quantityOrdered: 12, // e.g. the PO line was changed after the delivery
    previouslyReceived: 0,
    quantityReceived: 10,
    quantityExpected: 10,
  });
  assert.equal(figures.quantityExpected, 10);
  assert.equal(figures.difference, 0);
  assert.equal(figures.totalDifference, -2);
});

test("history is replayed in saving order (receiving id), per PO line", () => {
  const ordered = new Map([
    [1, 100],
    [2, 5],
  ]);
  // Given out of order on purpose.
  const figures = deliveryFiguresByItem(
    [
      { id: 30, receivingId: 3, purchaseOrderItemId: 1, quantityReceived: 45, quantityExpected: null },
      { id: 10, receivingId: 1, purchaseOrderItemId: 1, quantityReceived: 60, quantityExpected: null },
      { id: 11, receivingId: 1, purchaseOrderItemId: 2, quantityReceived: 0, quantityExpected: null },
    ],
    ordered,
  );

  assert.equal(figures.get(10)!.difference, -40);
  assert.equal(figures.get(30)!.previouslyReceived, 60);
  assert.equal(figures.get(30)!.difference, 5);
  assert.equal(figures.get(30)!.totalDifference, 5);
  assert.equal(figures.get(11)!.difference, -5);
});

test("history without the ordered quantity of a line is a programming error", () => {
  assert.throws(() =>
    deliveryFiguresByItem(
      [{ id: 1, receivingId: 1, purchaseOrderItemId: 9, quantityReceived: 1, quantityExpected: null }],
      new Map(),
    ),
  );
});

// ---------- Codes ----------

test("the reason and action codes are exactly the Excel values", () => {
  assert.deepEqual(
    [...REASON_CODES],
    ["BAD QUALITY", "EXTRA PCS", "LESS PCS IN BOX", "MISSING ITEM", "MORE PCS IN BOX", "EXTRA PALLET", "EXTRA BOXES"],
  );
  assert.deepEqual(
    [...ACTION_CODES],
    [
      "CORRECTED",
      "NEW ORDER",
      "REJECTED",
      "NOT DELIVERED",
      "WIN SUPPLIER",
      "WIN WASTE",
      "WRITE-OFF SUPPLIER",
      "WRITE-OFF WASTE",
      "DELIVERED LESS",
    ],
  );
  // Every direction code is a real reason code, and every reason fits a direction.
  for (const code of [...SHORT_DELIVERY_REASON_CODES, ...OVER_DELIVERY_REASON_CODES]) {
    assert.ok(REASON_CODES.includes(code));
  }
  for (const code of REASON_CODES) {
    assert.ok(SHORT_DELIVERY_REASON_CODES.includes(code) || OVER_DELIVERY_REASON_CODES.includes(code), code);
  }
});

// ---------- Line validation ----------

function check(quantityReceived: unknown, outstanding: number, reasonCode?: unknown, actionStatus?: unknown) {
  return validateReceivingLine({ quantityReceived, reasonCode, actionStatus }, outstanding);
}

function errorOf(result: ReturnType<typeof check>) {
  return result.ok ? null : result.error;
}

const QUANTITY_ERROR = "Each item must have a quantityReceived that is a whole number of 0 or more";

test("quantity must be a whole number of 0 or more", () => {
  for (const bad of [-1, 1.5, "3", null, undefined, Number.NaN, Infinity, MAX_QUANTITY + 1]) {
    assert.equal(errorOf(check(bad, 10)), QUANTITY_ERROR, `quantity ${String(bad)}`);
  }
  assert.equal(errorOf(check(MAX_QUANTITY, MAX_QUANTITY)), null);
});

test("exact delivery needs no reason or action", () => {
  assert.deepEqual(check(10, 10), {
    ok: true,
    value: { quantityReceived: 10, reasonCode: null, actionStatus: null },
  });
  // Empty strings mean "not chosen".
  assert.equal(errorOf(check(10, 10, "", "")), null);
  // An action alone is allowed.
  assert.equal(errorOf(check(10, 10, null, "CORRECTED")), null);
});

test("exact delivery with a reason needs an action", () => {
  assert.equal(errorOf(check(10, 10, "BAD QUALITY")), "actionStatus is required when a reasonCode is given");
  assert.equal(errorOf(check(10, 10, "BAD QUALITY", "WRITE-OFF SUPPLIER")), null);
});

test("short delivery needs a short-delivery reason and an action", () => {
  assert.equal(errorOf(check(4, 10)), "reasonCode is required for a partial delivery");
  assert.equal(errorOf(check(4, 10, "")), "reasonCode is required for a partial delivery");
  assert.equal(errorOf(check(4, 10, "LESS PCS IN BOX")), "actionStatus is required for a discrepancy");

  for (const reason of SHORT_DELIVERY_REASON_CODES) {
    assert.equal(errorOf(check(4, 10, reason, "DELIVERED LESS")), null, reason);
  }
  for (const reason of ["EXTRA PCS", "MORE PCS IN BOX", "EXTRA PALLET", "EXTRA BOXES"]) {
    assert.equal(errorOf(check(4, 10, reason, "DELIVERED LESS")), `reasonCode ${reason} does not fit a short delivery`);
  }
});

test("zero delivered is valid with a reason and an action", () => {
  assert.equal(errorOf(check(0, 10)), "reasonCode is required for a partial delivery");
  assert.equal(errorOf(check(0, 10, "MISSING ITEM")), "actionStatus is required for a discrepancy");
  assert.deepEqual(check(0, 10, "MISSING ITEM", "NOT DELIVERED"), {
    ok: true,
    value: { quantityReceived: 0, reasonCode: "MISSING ITEM", actionStatus: "NOT DELIVERED" },
  });
});

test("over-delivery needs an over-delivery reason and an action", () => {
  assert.equal(errorOf(check(12, 10)), "reasonCode is required for an over-delivery");
  assert.equal(errorOf(check(12, 10, "EXTRA PCS")), "actionStatus is required for a discrepancy");

  for (const reason of OVER_DELIVERY_REASON_CODES) {
    assert.equal(errorOf(check(12, 10, reason, "WIN SUPPLIER")), null, reason);
  }
  for (const reason of ["LESS PCS IN BOX", "MISSING ITEM"]) {
    assert.equal(errorOf(check(12, 10, reason, "WIN SUPPLIER")), `reasonCode ${reason} does not fit an over-delivery`);
  }
  // Anything delivered on a line with nothing outstanding is an over-delivery.
  assert.equal(errorOf(check(3, 0)), "reasonCode is required for an over-delivery");
});

test("unknown or old codes are refused", () => {
  // Old codes stored before the Excel codes were adopted are not accepted any more.
  assert.equal(errorOf(check(4, 10, "PARTIAL_DELIVERY", "DELIVERED LESS")), "Invalid reasonCode");
  assert.equal(errorOf(check(4, 10, "MISSING_ITEM", "DELIVERED LESS")), "Invalid reasonCode");
  assert.equal(errorOf(check(4, 10, "missing item", "DELIVERED LESS")), "Invalid reasonCode");
  assert.equal(errorOf(check(4, 10, 3, "DELIVERED LESS")), "Invalid reasonCode");
  assert.equal(errorOf(check(4, 10, "MISSING ITEM", "FOLLOW_UP")), "Invalid actionStatus");
  assert.equal(errorOf(check(10, 10, null, "NOPE")), "Invalid actionStatus");
});

// ---------- EP Kasser ----------

test("EP Kasser: empty stays null, 0 stays 0, invalid values are refused", () => {
  assert.equal(parseEpCount(undefined), null);
  assert.equal(parseEpCount(null), null);
  assert.equal(parseEpCount(0), 0);
  assert.equal(parseEpCount(3), 3);
  for (const bad of ["", "2", -1, 1.5, MAX_QUANTITY + 1]) {
    assert.equal(parseEpCount(bad), undefined, `epCount ${JSON.stringify(bad)}`);
  }
});

// ---------- Copenhagen day ----------

test("a winter day runs from 23:00 UTC the evening before (CET, UTC+1)", () => {
  const range = warehouseDayRange("2026-01-15")!;
  assert.equal(range.start.toISOString(), "2026-01-14T23:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-01-15T23:00:00.000Z");
});

test("a summer day runs from 22:00 UTC the evening before (CEST, UTC+2)", () => {
  const range = warehouseDayRange("2026-07-15")!;
  assert.equal(range.start.toISOString(), "2026-07-14T22:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-07-15T22:00:00.000Z");
});

test("clock-change days are 23 and 25 hours long", () => {
  const spring = warehouseDayRange("2026-03-29")!;
  assert.equal(spring.start.toISOString(), "2026-03-28T23:00:00.000Z");
  assert.equal(spring.end.toISOString(), "2026-03-29T22:00:00.000Z");

  const autumn = warehouseDayRange("2026-10-25")!;
  assert.equal(autumn.start.toISOString(), "2026-10-24T22:00:00.000Z");
  assert.equal(autumn.end.toISOString(), "2026-10-25T23:00:00.000Z");
});

test("year and month ends roll over correctly", () => {
  assert.equal(warehouseDayRange("2026-12-31")!.end.toISOString(), "2026-12-31T23:00:00.000Z");
  assert.equal(warehouseDayRange("2028-02-29")!.end.toISOString(), "2028-02-29T23:00:00.000Z");
});

test("malformed and impossible dates are refused", () => {
  for (const bad of ["", "2026-1-5", "2026-02-30", "2027-02-29", "2026-13-01", "2026-00-10", "26-01-01", "2026-01-01T00:00"]) {
    assert.equal(warehouseDayRange(bad), null, bad);
  }
});

test("an instant's warehouse date follows Copenhagen time", () => {
  assert.equal(warehouseDate(new Date("2026-01-14T23:30:00Z")), "2026-01-15");
  assert.equal(warehouseDate(new Date("2026-01-14T22:59:59Z")), "2026-01-14");
  assert.equal(warehouseDate(new Date("2026-07-14T22:30:00Z")), "2026-07-15");
});
