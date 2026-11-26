// The Receiving page's rules: the same codes and checks as the API
// (apps/api/src/receiving/rules.ts), so the employee sees a problem before
// pressing Save.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_CODES,
  isValidEpCount,
  lineDifference,
  matchesSearch,
  MAX_QUANTITY,
  OVER_DELIVERY_REASON_CODES,
  outstandingQuantity,
  parseEpCountInput,
  parseQuantityInput,
  REASON_CODES,
  reasonOptionsFor,
  SHORT_DELIVERY_REASON_CODES,
  validateLine,
} from "../src/receiving/receivingRules.ts";

function problem(quantityReceived: number | null, expected: number, reasonCode = "", actionStatus = "") {
  return validateLine({ quantityReceived, reasonCode, actionStatus }, expected);
}

test("the reason and action codes are exactly the Excel values, as in the API", () => {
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
  assert.deepEqual([...SHORT_DELIVERY_REASON_CODES], ["LESS PCS IN BOX", "MISSING ITEM", "BAD QUALITY"]);
  assert.deepEqual(
    [...OVER_DELIVERY_REASON_CODES],
    ["EXTRA PCS", "MORE PCS IN BOX", "EXTRA PALLET", "EXTRA BOXES", "BAD QUALITY"],
  );
});

test("difference is delivered minus outstanding; not entered has no difference", () => {
  assert.equal(outstandingQuantity(100, 60), 40);
  assert.equal(outstandingQuantity(10, 12), 0);
  assert.equal(lineDifference(null, 10), null);
  assert.equal(lineDifference(0, 10), -10);
  assert.equal(lineDifference(10, 10), 0);
  assert.equal(lineDifference(45, 40), 5);
});

test("the reason list fits the direction of the difference", () => {
  assert.deepEqual(reasonOptionsFor(-3), SHORT_DELIVERY_REASON_CODES);
  assert.deepEqual(reasonOptionsFor(2), OVER_DELIVERY_REASON_CODES);
  assert.deepEqual(reasonOptionsFor(0), REASON_CODES);
  assert.deepEqual(reasonOptionsFor(null), REASON_CODES);
});

test("nothing entered is not a problem; invalid quantities are", () => {
  assert.equal(problem(null, 10), null);
  for (const bad of [-1, 1.5, Number.NaN, MAX_QUANTITY + 1]) {
    assert.deepEqual(problem(bad, 10), { field: "quantity", message: "Enter a whole number of 0 or more." }, String(bad));
  }
});

test("exact delivery needs neither reason nor action, but a reason needs an action", () => {
  assert.equal(problem(10, 10), null);
  assert.equal(problem(10, 10, "", "CORRECTED"), null);
  assert.deepEqual(problem(10, 10, "BAD QUALITY"), { field: "action", message: "Choose an action for the reason given." });
  assert.equal(problem(10, 10, "BAD QUALITY", "WRITE-OFF SUPPLIER"), null);
});

test("short and zero deliveries need a short-delivery reason and an action", () => {
  for (const quantity of [4, 0]) {
    assert.deepEqual(problem(quantity, 10), { field: "reason", message: "Choose a reason for the short delivery." });
    assert.deepEqual(problem(quantity, 10, "MISSING ITEM"), {
      field: "action",
      message: "Choose an action for this discrepancy.",
    });
    assert.deepEqual(problem(quantity, 10, "EXTRA PCS", "NOT DELIVERED"), {
      field: "reason",
      message: "EXTRA PCS does not fit a short delivery.",
    });
    assert.equal(problem(quantity, 10, "MISSING ITEM", "NOT DELIVERED"), null);
  }
});

test("over-delivery needs an over-delivery reason and an action", () => {
  assert.deepEqual(problem(12, 10), { field: "reason", message: "Choose a reason for the over-delivery." });
  assert.deepEqual(problem(12, 10, "EXTRA PCS"), { field: "action", message: "Choose an action for this discrepancy." });
  assert.deepEqual(problem(12, 10, "LESS PCS IN BOX", "WIN SUPPLIER"), {
    field: "reason",
    message: "LESS PCS IN BOX does not fit an over-delivery.",
  });
  assert.equal(problem(12, 10, "EXTRA PALLET", "WIN SUPPLIER"), null);
  // Anything on a line with nothing outstanding is an over-delivery.
  assert.deepEqual(problem(1, 0), { field: "reason", message: "Choose a reason for the over-delivery." });
});

test("old codes are not accepted", () => {
  assert.deepEqual(problem(4, 10, "PARTIAL_DELIVERY", "DELIVERED LESS"), {
    field: "reason",
    message: "Choose a reason from the list.",
  });
  assert.deepEqual(problem(4, 10, "MISSING ITEM", "FOLLOW_UP"), {
    field: "action",
    message: "Choose an action from the list.",
  });
});

test("an empty Delivered box or EP Kasser is null, never 0", () => {
  assert.equal(parseQuantityInput(""), null);
  assert.equal(parseQuantityInput("  "), null);
  assert.equal(parseQuantityInput("0"), 0);
  assert.equal(parseQuantityInput("12"), 12);

  assert.equal(parseEpCountInput(""), null);
  assert.equal(parseEpCountInput("0"), 0);
  assert.equal(isValidEpCount(null), true);
  assert.equal(isValidEpCount(undefined), true);
  assert.equal(isValidEpCount(0), true);
  assert.equal(isValidEpCount(-1), false);
  assert.equal(isValidEpCount(1.5), false);
});

test("search matches PO number or article number, ignoring case, like the API", () => {
  const line = { poNumber: "PO-1001", articleNumber: "ART-55" };
  assert.equal(matchesSearch(line, ""), true);
  assert.equal(matchesSearch(line, "po-10"), true);
  assert.equal(matchesSearch(line, " art-55 "), true);
  assert.equal(matchesSearch(line, "ART-56"), false);
});
