// Which open PO line a scan selects. Pure functions with no imports, so they
// can be tested with plain `node --test`.
//
// A scan is one of:
//   - an exact PO number: that PO becomes the active PO, and later article
//     scans only look at its lines (PO-first scanning);
//   - otherwise an article number: the best matching line is selected.
//
// When an article is on several open PO lines, the line selected is:
//   1. one with an outstanding quantity (more than 0) before one without,
//   2. then the earliest expected delivery date (lines without a date last),
//   3. then the lowest PO number.
// A fully received line is only selected when no matching line has anything
// outstanding, and the page then warns that any quantity is an over-delivery.

export type ScanLine = {
  purchaseOrderItemId: number;
  purchaseOrderId: number;
  poNumber: string;
  articleNumber: string;
  // Outstanding before the next delivery.
  quantityExpected: number;
  expectedDeliveryDate: string | null;
};

export type ScanResult<T extends ScanLine> =
  | { kind: "po"; poNumber: string; lineCount: number }
  | { kind: "line"; target: T; matchCount: number; otherPoCount: number; nothingOutstanding: boolean }
  | { kind: "none"; reason: "no-match" | "not-on-active-po" };

function expectedTime(line: ScanLine) {
  const time = line.expectedDeliveryDate ? Date.parse(line.expectedDeliveryDate) : Number.NaN;

  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

// Sort order for candidate lines (best first).
export function compareScanCandidates(a: ScanLine, b: ScanLine) {
  const outstandingA = a.quantityExpected > 0 ? 0 : 1;
  const outstandingB = b.quantityExpected > 0 ? 0 : 1;

  if (outstandingA !== outstandingB) {
    return outstandingA - outstandingB;
  }

  const timeA = expectedTime(a);
  const timeB = expectedTime(b);

  if (timeA !== timeB) {
    return timeA < timeB ? -1 : 1;
  }

  return a.poNumber.localeCompare(b.poNumber) || a.purchaseOrderItemId - b.purchaseOrderItemId;
}

// `found` are the lines that match the scanned text (from
// GET /receivings/open-lines?search=, or the lines on screen when the server
// cannot be reached). `activePoNumber` is the PO scanned before, if any.
export function selectScanTarget<T extends ScanLine>(
  found: T[],
  term: string,
  activePoNumber: string | null,
): ScanResult<T> {
  const needle = term.trim().toLowerCase();

  if (!needle) {
    return { kind: "none", reason: "no-match" };
  }

  // 1. An exact PO number makes that PO active.
  const poLines = found.filter((line) => line.poNumber.toLowerCase() === needle);

  if (poLines.length > 0) {
    return { kind: "po", poNumber: poLines[0].poNumber, lineCount: poLines.length };
  }

  // 2. An article: exact article number first, then a partial article
  //    number, then a partial PO number (the API matches all three).
  const exactArticle = found.filter((line) => line.articleNumber.toLowerCase() === needle);
  const partialArticle = found.filter((line) => line.articleNumber.toLowerCase().includes(needle));
  const partialPo = found.filter((line) => line.poNumber.toLowerCase().includes(needle));

  let candidates =
    exactArticle.length > 0 ? exactArticle : partialArticle.length > 0 ? partialArticle : partialPo;

  if (activePoNumber) {
    if (candidates.length === 0) {
      return { kind: "none", reason: "no-match" };
    }

    candidates = candidates.filter((line) => line.poNumber === activePoNumber);

    if (candidates.length === 0) {
      return { kind: "none", reason: "not-on-active-po" };
    }
  }

  if (candidates.length === 0) {
    return { kind: "none", reason: "no-match" };
  }

  const sorted = [...candidates].sort(compareScanCandidates);
  const target = sorted[0];

  return {
    kind: "line",
    target,
    matchCount: sorted.length,
    otherPoCount: new Set(sorted.map((line) => line.purchaseOrderId)).size - 1,
    nothingOutstanding: target.quantityExpected === 0,
  };
}

// What the page tells the employee after a scan. `alreadyEntered` is the
// selected line's current Delivered value, if any.
export function scanMessageFor<T extends ScanLine>(
  result: ScanResult<T>,
  term: string,
  activePoNumber: string | null,
  alreadyEntered: number | null = null,
): { kind: "info" | "warning" | "error"; text: string } | null {
  if (result.kind === "po") {
    return {
      kind: "info",
      text: `${result.poNumber} selected (${result.lineCount} open line${result.lineCount === 1 ? "" : "s"}). Scan an article on this PO, or press Esc to search all POs.`,
    };
  }

  if (result.kind === "none") {
    return {
      kind: "error",
      text:
        result.reason === "not-on-active-po"
          ? `"${term.trim()}" is not an open line on ${activePoNumber}. Press Esc to search all POs.`
          : `No open purchase order line matches "${term.trim()}".`,
    };
  }

  const { target } = result;
  const where = `${target.poNumber} / ${target.articleNumber}`;
  const parts: string[] = [];

  if (result.nothingOutstanding) {
    parts.push(
      `${where} has nothing outstanding (fully received on this line). Any quantity entered is an over-delivery.`,
    );
  }

  if (result.otherPoCount > 0) {
    parts.push(
      `"${term.trim()}" is on ${result.otherPoCount + 1} open POs; selected ${target.poNumber}${
        result.nothingOutstanding ? "" : " (quantity outstanding, earliest expected delivery)"
      }. To use another PO, scan its PO number first.`,
    );
  }

  if (alreadyEntered !== null) {
    parts.push(`${where} already has ${alreadyEntered} entered; type the new total to replace it.`);
  }

  if (parts.length === 0) {
    return null;
  }

  return { kind: result.nothingOutstanding ? "warning" : "info", text: parts.join(" ") };
}
