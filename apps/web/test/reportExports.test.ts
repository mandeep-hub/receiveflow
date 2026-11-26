// The six end-of-day exports, built for real (as the Report page does) and
// read back: Excel workbooks with SheetJS, PDFs as their (uncompressed) text.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import type { jsPDF } from "jspdf";
import {
  discrepancyPdf,
  discrepancyWorkbook,
  fullReportPdf,
  fullReportWorkbook,
  NOT_RECEIVED_SHEET,
  summaryPdf,
  summaryWorkbook,
} from "../src/report/reportExports.ts";
import {
  DISCREPANCY_COLUMNS,
  FULL_REPORT_COLUMNS,
  NO_NOT_RECEIVED_TEXT,
  NOT_RECEIVED_COLUMNS,
  type NotReceivedLine,
  type ReportResponse,
  type ReportRow,
} from "../src/report/reportRows.ts";

const formatDateTime = (value: string) => `at ${value}`;

// A delivery recorded as 0 on another PO (a discrepancy row).
const zeroDelivery: ReportRow = {
  receivingId: 9,
  receivedAt: "2026-11-26T08:00:00.000Z",
  purchaseOrderId: 40,
  poNumber: "PO-ZERO-1",
  supplier: "Fresh Fruits Denmark",
  purchaseOrderItemId: 400,
  articleNumber: "ZERO-ART",
  product: "Zero Pears",
  quantityOrdered: 8,
  previouslyReceived: 0,
  quantityExpected: 8,
  quantityReceived: 0,
  remainingQuantity: 8,
  difference: -8,
  reasonCode: "MISSING ITEM",
  actionStatus: "NOT DELIVERED",
  epCount: null,
};

// The test PO TEST-UNDELIVERED-1126: nothing entered on either line.
function line(overrides: Partial<NotReceivedLine>): NotReceivedLine {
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

const pinkLady = line({});
const greenApples = line({ purchaseOrderItemId: 502, articleNumber: "1001", product: "Green Apples", quantityOrdered: 5, quantityExpected: 5 });

function reportWith(notReceived: NotReceivedLine[] | undefined): ReportResponse {
  return {
    date: "2026-11-26",
    summary: { totalPurchaseOrders: 1, totalItems: 1, totalDelivered: 0, totalEpKasser: 0, totalDiscrepancies: 1 },
    rows: [zeroDelivery],
    ...(notReceived === undefined ? {} : { notReceived }),
  };
}

const withLines = reportWith([pinkLady, greenApples]);

function sheetRows(workbook: XLSX.WorkBook, name: string) {
  return XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[name], { header: 1, defval: "" });
}

function pdfText(pdf: jsPDF) {
  return pdf.output();
}

const workbooks = {
  summary: () => summaryWorkbook(withLines),
  discrepancies: () => discrepancyWorkbook(withLines),
  "full report": () => fullReportWorkbook(withLines, formatDateTime),
};

const pdfs = {
  summary: (report: ReportResponse) => summaryPdf(report),
  discrepancies: (report: ReportResponse) => discrepancyPdf(report),
  "full report": (report: ReportResponse) => fullReportPdf(report, formatDateTime),
};

for (const [name, build] of Object.entries(workbooks)) {
  test(`${name} Excel: a separate "Not Received" sheet lists the undelivered lines`, () => {
    const workbook = build();

    assert.equal(workbook.SheetNames.length, 2);
    assert.equal(workbook.SheetNames[1], NOT_RECEIVED_SHEET);

    const rows = sheetRows(workbook, NOT_RECEIVED_SHEET);
    const header = rows.findIndex((r) => r[0] === NOT_RECEIVED_COLUMNS[0]);

    assert.deepEqual(rows[header], [...NOT_RECEIVED_COLUMNS]);
    assert.deepEqual(rows[header + 1], ["TEST-UNDELIVERED-1126", "Test Supplier", "1005", "Pink Lady", 10, 0, 10, 0]);
    assert.deepEqual(rows[header + 2], ["TEST-UNDELIVERED-1126", "Test Supplier", "1001", "Green Apples", 5, 0, 5, 0]);
    assert.deepEqual(rows.slice(-2).map((r) => r.slice(0, 2)), [
      ["Not Received Lines", 2],
      ["Outstanding Quantity", 15],
    ]);

    // The zero delivery is recorded, so it is not listed as not received.
    assert.ok(!rows.flat().includes("ZERO-ART"));
  });
}

for (const [name, build] of Object.entries(pdfs)) {
  test(`${name} PDF: a "Not Received" table lists the undelivered lines`, () => {
    const text = pdfText(build(withLines));

    assert.ok(text.includes("(Not Received)"), "heading");
    assert.ok(text.includes("(TEST-UNDELIVERED-1126)"));
    assert.ok(text.includes("(Pink Lady)"));
    assert.ok(text.includes("(Green Apples)"));
    assert.ok(text.includes("Lines: 2, outstanding quantity: 15"));
    assert.ok(!text.includes(NO_NOT_RECEIVED_TEXT));
  });

  test(`${name} PDF: works with an empty or missing not-received list`, () => {
    for (const report of [reportWith([]), reportWith(undefined)]) {
      const text = pdfText(build(report));

      assert.ok(text.includes("(Not Received)"));
      assert.ok(text.includes(NO_NOT_RECEIVED_TEXT));
      assert.ok(text.includes("Lines: 0, outstanding quantity: 0"));
    }
  });
}

test("the existing worksheets keep their names, titles and columns", () => {
  const summary = sheetRows(summaryWorkbook(withLines), "Summary");
  assert.equal(summaryWorkbook(withLines).SheetNames[0], "Summary");
  assert.deepEqual(summary.slice(0, 4).map((r) => r[0]), ["ReceiveFlow - End-of-Day Summary", "Report Date: 2026-11-26", "", "Summary"]);
  assert.deepEqual(summary.slice(4).map((r) => r.slice(0, 2)), [
    ["Total POs", 1],
    ["Total Items", 1],
    ["Total Delivered", 0],
    ["Total EP Kasser", 0],
    ["Total Discrepancies", 1],
    ["Total Not Received Lines", 2],
    ["Total Not Received Outstanding Qty", 15],
  ]);

  const discrepancies = sheetRows(discrepancyWorkbook(withLines), "Discrepancies");
  assert.equal(discrepancies[0][0], "ReceiveFlow - Discrepancy Summary");
  assert.deepEqual(discrepancies[3], [...DISCREPANCY_COLUMNS]);
  // Only recorded deliveries; the recorded zero delivery is here, once.
  assert.deepEqual(discrepancies.slice(4).map((r) => r[2]), ["ZERO-ART"]);

  const full = sheetRows(fullReportWorkbook(withLines, formatDateTime), "Full Receiving Report");
  assert.equal(full[0][0], "ReceiveFlow - Full Receiving Report");
  assert.deepEqual(full[3], [...FULL_REPORT_COLUMNS]);
  assert.deepEqual(full.slice(4).map((r) => r[2]), ["ZERO-ART"]);
  // The undelivered lines are not mixed into the delivery rows.
  assert.ok(!full.flat().includes("Pink Lady"));
});

test("Excel exports work with an empty or missing not-received list", () => {
  for (const report of [reportWith([]), reportWith(undefined)]) {
    for (const workbook of [summaryWorkbook(report), discrepancyWorkbook(report), fullReportWorkbook(report, formatDateTime)]) {
      const rows = sheetRows(workbook, NOT_RECEIVED_SHEET);

      assert.ok(rows.some((r) => r[0] === NO_NOT_RECEIVED_TEXT));
      assert.deepEqual(rows.slice(-2).map((r) => r.slice(0, 2)), [
        ["Not Received Lines", 0],
        ["Outstanding Quantity", 0],
      ]);
    }

    assert.deepEqual(sheetRows(summaryWorkbook(report), "Summary").slice(-2).map((r) => r.slice(0, 2)), [
      ["Total Not Received Lines", 0],
      ["Total Not Received Outstanding Qty", 0],
    ]);
  }
});
