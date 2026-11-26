// End-of-day report: response types (GET /receivings/report) and the
// columns shared by the screen, the Excel exports and the PDF exports.
// Pure functions with no imports, so they can be tested with plain
// `node --test`.

export const WAREHOUSE_TIME_ZONE = "Europe/Copenhagen";

// One delivered PO line. Old receivings (saved before quantityExpected was
// stored) get quantityExpected recalculated by the API from earlier
// deliveries, may have an old reason/action code, epCount 0 and no
// receivedBy; all of these display as they are.
export type ReportRow = {
  day?: string;
  receivingId: number;
  receivedAt: string;
  receivedBy?: string | null;
  purchaseOrderId: number;
  poNumber: string;
  supplier: string;
  purchaseOrderItemId: number;
  articleNumber: string;
  product: string;
  quantityOrdered: number;
  // Delivered on this line before this delivery.
  previouslyReceived: number;
  // Outstanding before this delivery: max(ordered - previouslyReceived, 0).
  quantityExpected?: number;
  quantityReceived: number;
  // Same value as quantityExpected (kept by the API for older clients).
  remainingQuantity: number;
  // quantityReceived - outstanding before this delivery.
  difference: number;
  totalReceived?: number;
  totalDifference?: number;
  reasonCode: string | null;
  actionStatus: string | null;
  // EP Kasser. null = left empty (never shown as 0).
  epCount: number | null;
};

// A PO line expected on the report date (its PO's expected delivery date)
// that still has quantity outstanding and has no delivery entered on that
// date. It may have been partly received on an earlier day. A line entered
// as 0 delivered is not one of these: it is a ReportRow (with its reason and
// action). Not-received lines have no reason or action, because nothing was
// entered for them.
export type NotReceivedLine = {
  purchaseOrderId: number;
  poNumber: string;
  supplier: string;
  expectedDeliveryDate: string | null;
  purchaseOrderItemId: number;
  articleNumber: string;
  product: string;
  quantityOrdered: number;
  previouslyReceived: number;
  // Outstanding: max(ordered - previouslyReceived, 0); always more than 0 here.
  quantityExpected: number;
};

export type ReportResponse = {
  date: string;
  timeZone?: string;
  summary: {
    totalPurchaseOrders: number;
    totalItems: number;
    totalDelivered: number;
    totalEpKasser: number;
    totalDiscrepancies: number;
    totalNotReceived?: number;
  };
  rows: ReportRow[];
  notReceived?: NotReceivedLine[];
};

// Today's date (YYYY-MM-DD) in the warehouse time zone. The API's report day
// runs from midnight to midnight Europe/Copenhagen, so the default date must
// be the Copenhagen date, not the UTC date.
export function copenhagenDate(now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: WAREHOUSE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
}

// Outstanding before this delivery. Falls back to remainingQuantity (the
// same value) if quantityExpected is missing from the response.
export function outstandingBefore(row: ReportRow) {
  return row.quantityExpected ?? row.remainingQuantity;
}

// EP Kasser as a cell value: empty when not entered. 0 stays 0.
export function epKasserCell(epCount: number | null | undefined): number | "" {
  return epCount ?? "";
}

export type CellValue = string | number;

// Columns in an order that reads as a sum, left to right:
//   Outstanding before = max(Ordered - Received before, 0)
//   Difference         = Delivered - Outstanding before
export const DISCREPANCY_COLUMNS = [
  "PO Number",
  "Supplier",
  "Article",
  "Product",
  "Ordered",
  "Received Before",
  "Outstanding Before",
  "Delivered",
  "Difference",
  "Reason Code",
  "Action Required",
] as const;

export const FULL_REPORT_COLUMNS = [
  "PO Number",
  "Supplier",
  "Article",
  "Product",
  "Ordered",
  "Received Before",
  "Outstanding Before",
  "Delivered",
  "Difference",
  "Reason Code",
  "Action Required",
  "EP Kasser",
  "Received At",
] as const;

// `noCode` is what an empty reason/action shows ("" in Excel, "—" in PDF).
export function discrepancyRowValues(row: ReportRow, noCode = ""): CellValue[] {
  return [
    row.poNumber,
    row.supplier,
    row.articleNumber,
    row.product,
    row.quantityOrdered,
    row.previouslyReceived,
    outstandingBefore(row),
    row.quantityReceived,
    row.difference,
    row.reasonCode ?? noCode,
    row.actionStatus ?? noCode,
  ];
}

export function fullReportRowValues(
  row: ReportRow,
  formatDateTime: (value: string) => string,
  noCode = "",
): CellValue[] {
  return [
    ...discrepancyRowValues(row, noCode),
    epKasserCell(row.epCount),
    formatDateTime(row.receivedAt),
  ];
}

// ---------- Not received ----------

export const NOT_RECEIVED_TITLE = "Not Received";

export const NOT_RECEIVED_EXPLANATION =
  "PO lines expected on this date with quantity outstanding and no delivery entered on this date. " +
  "A line entered as 0 delivered is listed with the deliveries instead.";

export const NO_NOT_RECEIVED_TEXT = "No expected lines are missing a delivery for this date.";

export const NOT_RECEIVED_COLUMNS = [
  "PO Number",
  "Supplier",
  "Article",
  "Product",
  "Ordered",
  "Previously Received",
  "Outstanding",
  "Delivered",
] as const;

// The not-received lines of a report. A missing list (an older API) is
// empty. A line that also has a delivery row on this date (for example
// entered as 0) is never listed: it was recorded, so it is not "not received".
export function notReceivedLines(report: Pick<ReportResponse, "rows" | "notReceived">) {
  const deliveredLineIds = new Set(report.rows.map((row) => row.purchaseOrderItemId));

  return (report.notReceived ?? []).filter((line) => !deliveredLineIds.has(line.purchaseOrderItemId));
}

// Delivered is 0: nothing was entered. No reason or action is given.
export function notReceivedRowValues(line: NotReceivedLine): CellValue[] {
  return [
    line.poNumber,
    line.supplier,
    line.articleNumber,
    line.product,
    line.quantityOrdered,
    line.previouslyReceived,
    line.quantityExpected,
    0,
  ];
}

export function notReceivedTotals(lines: NotReceivedLine[]) {
  return {
    lines: lines.length,
    outstanding: lines.reduce((total, line) => total + line.quantityExpected, 0),
  };
}

// The summary table (screen cards, summary Excel and summary PDF): the
// existing five figures, then the not-received figures.
export function summaryTableRows(report: ReportResponse): [string, number][] {
  const totals = notReceivedTotals(notReceivedLines(report));

  return [
    ["Total POs", report.summary.totalPurchaseOrders],
    ["Total Items", report.summary.totalItems],
    ["Total Delivered", report.summary.totalDelivered],
    ["Total EP Kasser", report.summary.totalEpKasser],
    ["Total Discrepancies", report.summary.totalDiscrepancies],
    ["Total Not Received Lines", totals.lines],
    ["Total Not Received Outstanding Qty", totals.outstanding],
  ];
}

export function isDiscrepancy(row: ReportRow) {
  return row.difference !== 0;
}

export function formatSignedDifference(difference: number) {
  return difference > 0 ? `+${difference}` : String(difference);
}
