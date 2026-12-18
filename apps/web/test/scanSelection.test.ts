// Which PO line a scan selects on the Receiving page, and what the page says.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareScanCandidates,
  scanMessageFor,
  selectScanTarget,
  type ScanLine,
} from "../src/receiving/scanSelection.ts";

let nextId = 1;

function line(
  poNumber: string,
  articleNumber: string,
  quantityExpected: number,
  expectedDeliveryDate: string | null,
  purchaseOrderId = Number(poNumber.replace(/\D/g, "")),
): ScanLine {
  return {
    purchaseOrderItemId: nextId++,
    purchaseOrderId,
    poNumber,
    articleNumber,
    quantityExpected,
    expectedDeliveryDate,
  };
}

function selected(found: ScanLine[], term: string, activePo: string | null = null) {
  const result = selectScanTarget(found, term, activePo);
  assert.equal(result.kind, "line", JSON.stringify(result));
  return result.kind === "line" ? result : (undefined as never);
}

test("a line with quantity outstanding wins over a fully received line, whatever the dates", () => {
  const fullyReceived = line("PO-100", "ART-1", 0, "2026-01-01T00:00:00.000Z");
  const outstanding = line("PO-200", "ART-1", 5, "2026-03-01T00:00:00.000Z");

  const result = selected([fullyReceived, outstanding], "ART-1");
  assert.equal(result.target, outstanding);
  assert.equal(result.nothingOutstanding, false);
  assert.equal(result.matchCount, 2);
  assert.equal(result.otherPoCount, 1);
});

test("among lines with quantity outstanding: earliest expected delivery, then PO number", () => {
  const later = line("PO-100", "ART-2", 5, "2026-03-02T00:00:00.000Z");
  const earliestB = line("PO-300", "ART-2", 5, "2026-03-01T00:00:00.000Z");
  const earliestA = line("PO-250", "ART-2", 5, "2026-03-01T00:00:00.000Z");
  const noDate = line("PO-050", "ART-2", 5, null);

  assert.equal(selected([later, earliestB, noDate, earliestA], "ART-2").target, earliestA);
  // Without dates, the PO number decides; lines without a date come last.
  assert.equal(selected([noDate, later], "ART-2").target, later);
  assert.equal(
    [noDate, later, earliestB, earliestA].sort(compareScanCandidates)[3],
    noDate,
  );
});

test("a fully received line is only selected when nothing matching is outstanding, with a warning", () => {
  const a = line("PO-100", "ART-3", 0, "2026-01-02T00:00:00.000Z");
  const b = line("PO-200", "ART-3", 0, "2026-01-01T00:00:00.000Z");

  const result = selected([a, b], "ART-3");
  assert.equal(result.target, b);
  assert.equal(result.nothingOutstanding, true);

  const message = scanMessageFor(result, "ART-3", null);
  assert.equal(message?.kind, "warning");
  assert.match(message!.text, /PO-200 \/ ART-3 has nothing outstanding/);
  assert.match(message!.text, /over-delivery/);
});

test("an exact article number is preferred over partial article and PO number matches", () => {
  // The API also matches "ART-4" inside "ART-40" and inside a PO number.
  const exact = line("PO-500", "ART-4", 1, "2026-05-01T00:00:00.000Z");
  const partialArticle = line("PO-100", "ART-40", 9, "2026-01-01T00:00:00.000Z");
  const poMatch = line("ART-4-PO", "OTHER", 9, "2026-01-01T00:00:00.000Z", 900);

  assert.equal(selected([partialArticle, poMatch, exact], "art-4").target, exact);
  assert.equal(selected([partialArticle, poMatch], "ART-4").target, partialArticle);
});

test("an exact PO number selects that PO instead of a line (PO-first scanning)", () => {
  const lines = [line("PO-700", "ART-5", 3, null), line("PO-700", "ART-6", 2, null)];

  assert.deepEqual(selectScanTarget(lines, " po-700 ", null), { kind: "po", poNumber: "PO-700", lineCount: 2 });
  const message = scanMessageFor(selectScanTarget(lines, "PO-700", null), "PO-700", null);
  assert.equal(message?.kind, "info");
  assert.match(message!.text, /PO-700 selected \(2 open lines\)/);
});

test("with an active PO, an article scan only selects that PO's line", () => {
  const onOtherPo = line("PO-100", "ART-7", 5, "2026-01-01T00:00:00.000Z");
  const onActivePo = line("PO-900", "ART-7", 5, "2026-09-01T00:00:00.000Z");

  // Without an active PO the earlier delivery date would win.
  assert.equal(selected([onOtherPo, onActivePo], "ART-7").target, onOtherPo);
  assert.equal(selected([onOtherPo, onActivePo], "ART-7", "PO-900").target, onActivePo);
});

test("with an active PO, an article that is not on it is refused, not taken from another PO", () => {
  const elsewhere = line("PO-100", "ART-8", 5, null);
  const result = selectScanTarget([elsewhere], "ART-8", "PO-900");

  assert.deepEqual(result, { kind: "none", reason: "not-on-active-po" });
  assert.deepEqual(scanMessageFor(result, "ART-8", "PO-900"), {
    kind: "error",
    text: '"ART-8" is not an open line on PO-900. Press Esc to search all POs.',
  });
});

test("no match, or an empty scan, selects nothing", () => {
  assert.deepEqual(selectScanTarget([], "ART-9", null), { kind: "none", reason: "no-match" });
  assert.deepEqual(selectScanTarget([line("PO-1", "ART-9", 1, null)], "  ", null), {
    kind: "none",
    reason: "no-match",
  });
  assert.equal(scanMessageFor({ kind: "none", reason: "no-match" }, "ART-9", null)?.text, 'No open purchase order line matches "ART-9".');
});

test("the message names the selected PO when the article is on several POs", () => {
  const a = line("PO-100", "ART-10", 5, "2026-01-01T00:00:00.000Z");
  const b = line("PO-200", "ART-10", 5, "2026-02-01T00:00:00.000Z");

  const result = selected([b, a], "ART-10");
  const message = scanMessageFor(result, "ART-10", null);
  assert.equal(message?.kind, "info");
  assert.match(message!.text, /is on 2 open POs; selected PO-100 \(quantity outstanding, earliest expected delivery\)/);
  assert.match(message!.text, /scan its PO number first/);
});

test("a single clear match needs no message, unless the line already has a quantity", () => {
  const only = line("PO-100", "ART-11", 5, null);
  const result = selected([only], "ART-11");

  assert.equal(scanMessageFor(result, "ART-11", null), null);
  assert.match(scanMessageFor(result, "ART-11", null, 3)!.text, /already has 3 entered; type the new total/);
});
