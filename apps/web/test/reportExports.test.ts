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
  DELIVERY_HISTORY_COLUMNS,
  DISCREPANCY_COLUMNS,
  DISCREPANCY_NOTE,
  FULL_REPORT_COLUMNS,
  LINE_RESULTS_COLUMNS,
  LINE_RESULTS_TITLE,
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
  test(`${name} Excel: a separate "Expected, Not Entered" sheet lists the undelivered lines`, () => {
    const workbook = build();

    assert.equal(workbook.SheetNames.length, 2);
    assert.equal(workbook.SheetNames[1], NOT_RECEIVED_SHEET);
    assert.equal(NOT_RECEIVED_SHEET, "Expected, Not Entered");

    const rows = sheetRows(workbook, NOT_RECEIVED_SHEET);
    const header = rows.findIndex((r) => r[0] === NOT_RECEIVED_COLUMNS[0]);

    assert.equal(rows[0][0], "ReceiveFlow - Expected, Not Entered");
    assert.deepEqual(rows[header], [...NOT_RECEIVED_COLUMNS]);
    assert.deepEqual(rows[header + 1], ["TEST-UNDELIVERED-1126", "Test Supplier", "1005", "Pink Lady", 10, 0, 10, 0]);
    assert.deepEqual(rows[header + 2], ["TEST-UNDELIVERED-1126", "Test Supplier", "1001", "Green Apples", 5, 0, 5, 0]);
    assert.deepEqual(rows.slice(-2).map((r) => r.slice(0, 2)), [
      ["Expected, Not Entered Lines", 2],
      ["Outstanding Now", 15],
    ]);
    assert.ok(!rows.flat().includes("Not Received"));

    // The zero delivery is recorded, so it is not listed as not received.
    assert.ok(!rows.flat().includes("ZERO-ART"));
  });
}

for (const [name, build] of Object.entries(pdfs)) {
  test(`${name} PDF: an "Expected, Not Entered" table lists the undelivered lines`, () => {
    const text = pdfText(build(withLines));

    assert.ok(text.includes("(Expected, Not Entered)"), "heading");
    assert.ok(!text.includes("(Not Received)"));
    assert.ok(text.includes("(Outstanding Now)"));
    assert.ok(text.includes("(TEST-UNDELIVERED-1126)"));
    assert.ok(text.includes("(Pink Lady)"));
    assert.ok(text.includes("(Green Apples)"));
    assert.ok(text.includes("Lines: 2, outstanding now: 15"));
    assert.ok(!text.includes(NO_NOT_RECEIVED_TEXT));
  });

  test(`${name} PDF: works with an empty or missing not-received list`, () => {
    for (const report of [reportWith([]), reportWith(undefined)]) {
      const text = pdfText(build(report));

      assert.ok(text.includes("(Expected, Not Entered)"));
      assert.ok(text.includes(NO_NOT_RECEIVED_TEXT));
      assert.ok(text.includes("Lines: 0, outstanding now: 0"));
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
    ["Total Delivered (all deliveries)", 0],
    ["Total EP Kasser", 0],
    ["Total Discrepancies", 1],
    ["Total Expected, Not Entered Lines", 2],
    ["Total Expected, Not Entered Outstanding Qty", 15],
  ]);

  // The discrepancy note sits between the date and the columns.
  const discrepancies = sheetRows(discrepancyWorkbook(withLines), "Discrepancies");
  assert.equal(discrepancies[0][0], "ReceiveFlow - Discrepancy Summary");
  assert.equal(discrepancies[2][0], DISCREPANCY_NOTE);
  // The existing columns, unchanged, plus Delivery Result at the end.
  assert.deepEqual(discrepancies[4], [...DISCREPANCY_COLUMNS, "Delivery Result"]);
  // Only recorded deliveries; the recorded zero delivery is here, once,
  // followed by its line result.
  assert.deepEqual(discrepancies[5].slice(0, 3), ["PO-ZERO-1", "Fresh Fruits Denmark", "ZERO-ART"]);
  assert.equal(discrepancies[7][0], "Line Results");
  // Rows are read back padded to the sheet's widest row, so compare 8 cells.
  assert.deepEqual(discrepancies[10].slice(0, 8), ["PO-ZERO-1", "Fresh Fruits Denmark", "ZERO-ART", "Zero Pears", 8, 0, 8, -8]);
  assert.equal(discrepancies.length, 11);

  const full = sheetRows(fullReportWorkbook(withLines, formatDateTime), "Full Receiving Report");
  assert.equal(full[0][0], "ReceiveFlow - Full Receiving Report");
  assert.equal(full[2][0], DISCREPANCY_NOTE);
  assert.deepEqual(full[4], [...FULL_REPORT_COLUMNS]);
  assert.deepEqual(full.slice(5).map((r) => r[2]), ["ZERO-ART"]);
  // The undelivered lines are not mixed into the delivery rows.
  assert.ok(!full.flat().includes("Pink Lady"));
});

test("Excel exports work with an empty or missing not-received list", () => {
  for (const report of [reportWith([]), reportWith(undefined)]) {
    for (const workbook of [summaryWorkbook(report), discrepancyWorkbook(report), fullReportWorkbook(report, formatDateTime)]) {
      const rows = sheetRows(workbook, NOT_RECEIVED_SHEET);

      assert.ok(rows.some((r) => r[0] === NO_NOT_RECEIVED_TEXT));
      assert.deepEqual(rows.slice(-2).map((r) => r.slice(0, 2)), [
        ["Expected, Not Entered Lines", 0],
        ["Outstanding Now", 0],
      ]);
    }

    assert.deepEqual(sheetRows(summaryWorkbook(report), "Summary").slice(-2).map((r) => r.slice(0, 2)), [
      ["Total Expected, Not Entered Lines", 0],
      ["Total Expected, Not Entered Outstanding Qty", 0],
    ]);
  }
});

// The first words of the note, which fit on one PDF line at any page width.
const NOTE_START = "Discrepancies record differences at the time of each delivery.";

test("discrepancy and full-report PDFs carry the discrepancy note; the summary PDF does not need it", () => {
  assert.ok(DISCREPANCY_NOTE.startsWith(NOTE_START));
  assert.ok(pdfText(discrepancyPdf(withLines)).includes(NOTE_START));
  assert.ok(pdfText(fullReportPdf(withLines, formatDateTime)).includes(NOTE_START));
  assert.ok(!pdfText(summaryPdf(withLines)).includes(NOTE_START));
});

// The real test: PO 200264, 40 ordered, 35 delivered (-5), then the missing 5
// delivered later the same day, as GET /receivings/report returns it (rows
// in save order, running totals from the API). The historical -5 must stay,
// and the make-up delivery must be shown too.
function po200264Report(): ReportResponse {
  const delivery = (overrides: Partial<ReportRow>): ReportRow => ({
    ...zeroDelivery,
    purchaseOrderId: 264,
    poNumber: "200264",
    supplier: "Test Supplier",
    purchaseOrderItemId: 14,
    articleNumber: "1005",
    product: "Pink Lady",
    quantityOrdered: 40,
    ...overrides,
  });

  return {
    date: "2026-12-04",
    summary: { totalPurchaseOrders: 1, totalItems: 2, totalDelivered: 40, totalEpKasser: 0, totalDiscrepancies: 1 },
    rows: [
      delivery({ receivingId: 31, previouslyReceived: 0, quantityExpected: 40, remainingQuantity: 40, quantityReceived: 35, difference: -5, totalReceived: 35, totalDifference: -5, reasonCode: "LESS PCS IN BOX", actionStatus: "DELIVERED LESS" }),
      delivery({ receivingId: 32, previouslyReceived: 35, quantityExpected: 5, remainingQuantity: 5, quantityReceived: 5, difference: 0, totalReceived: 40, totalDifference: 0, reasonCode: null, actionStatus: null }),
    ],
    notReceived: [],
  };
}

// Ordered, Received Before, Outstanding Before, Delivered, Difference, Reason, Action, Result.
const PO_200264_HISTORY = [
  ["200264", 40, 0, 40, 35, -5, "LESS PCS IN BOX", "DELIVERED LESS", "Short delivery"],
  ["200264", 40, 35, 5, 5, 0, "", "", "Completed outstanding"],
];

test("PO 200264 discrepancy Excel: both deliveries, then the line result 40 / 40 / 0 / 0", () => {
  const rows = sheetRows(discrepancyWorkbook(po200264Report()), "Discrepancies");

  assert.deepEqual(rows[4], [...DELIVERY_HISTORY_COLUMNS]);
  assert.deepEqual(
    rows.slice(5, 7).map((r) => [r[0], ...r.slice(4)]),
    PO_200264_HISTORY,
  );
  assert.equal(rows[8][0], LINE_RESULTS_TITLE);
  // Rows are read back padded to the sheet's widest row, so compare 8 cells.
  assert.deepEqual(rows[10].slice(0, 8), [...LINE_RESULTS_COLUMNS]);
  assert.deepEqual(rows[11].slice(0, 8), ["200264", "Test Supplier", "1005", "Pink Lady", 40, 40, 0, 0]);
  assert.equal(rows.length, 12);
});

test("PO 200264 discrepancy PDF: both deliveries and the line result", () => {
  const text = pdfText(discrepancyPdf(po200264Report()));

  assert.ok(text.includes("(Delivery Result)"));
  assert.ok(text.includes("(Short delivery)"));
  assert.ok(text.includes("(Completed outstanding)"));
  assert.ok(text.includes("(LESS PCS IN BOX)"));
  assert.ok(text.includes(`(${LINE_RESULTS_TITLE})`));
  for (const heading of LINE_RESULTS_COLUMNS) {
    assert.ok(text.includes(`(${heading})`), heading);
  }
  // PO 200264 appears once per delivery and once in the line results.
  assert.equal(text.split("(200264)").length - 1, 3);
});

test("PO 200264: discrepancy count stays 1, the full report keeps both rows, totals are 40 and 0", () => {
  const report = po200264Report();

  const full = sheetRows(fullReportWorkbook(report, formatDateTime), "Full Receiving Report").slice(5);
  assert.deepEqual(full.map((r) => [r[6], r[7], r[8]]), [[40, 35, -5], [5, 5, 0]]);

  const summary = sheetRows(summaryWorkbook(report), "Summary").slice(4);
  assert.equal(summary.find((r) => r[0] === "Total Discrepancies")?.[1], 1);
  assert.equal(summary.find((r) => r[0] === "Total Delivered (all deliveries)")?.[1], 40);
  assert.equal(summary.find((r) => r[0] === "Total Expected, Not Entered Outstanding Qty")?.[1], 0);
});
