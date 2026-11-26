// The six end-of-day report exports (summary, discrepancies and full report,
// each as Excel and PDF). Each function builds the file and returns it; the
// Report page names and saves it. No `@/` imports, so these can be tested
// with plain `node --test`.
//
// Every export keeps its existing content and adds the "Not Received" lines
// after it: in Excel as a separate "Not Received" worksheet (the existing
// worksheet is unchanged), in PDF as a table below the existing one.
import * as XLSX from "xlsx";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  DISCREPANCY_COLUMNS,
  discrepancyRowValues,
  FULL_REPORT_COLUMNS,
  fullReportRowValues,
  isDiscrepancy,
  NO_NOT_RECEIVED_TEXT,
  NOT_RECEIVED_COLUMNS,
  NOT_RECEIVED_EXPLANATION,
  NOT_RECEIVED_TITLE,
  notReceivedLines,
  notReceivedRowValues,
  notReceivedTotals,
  summaryTableRows,
  type ReportResponse,
} from "./reportRows.ts";

export const NOT_RECEIVED_SHEET = "Not Received";

type FormatDateTime = (value: string) => string;

// ---------- Excel ----------

// The "Not Received" worksheet added to all three workbooks.
function notReceivedSheet(report: ReportResponse) {
  const lines = notReceivedLines(report);
  const totals = notReceivedTotals(lines);

  const data = [
    [`ReceiveFlow - ${NOT_RECEIVED_TITLE}`],
    [`Report Date: ${report.date}`],
    [NOT_RECEIVED_EXPLANATION],
    [],
    [...NOT_RECEIVED_COLUMNS],
    ...(lines.length > 0 ? lines.map(notReceivedRowValues) : [[NO_NOT_RECEIVED_TEXT]]),
    [],
    ["Not Received Lines", totals.lines],
    ["Outstanding Quantity", totals.outstanding],
  ];

  const worksheet = XLSX.utils.aoa_to_sheet(data);

  worksheet["!cols"] = [
    { wch: 15 },
    { wch: 25 },
    { wch: 15 },
    { wch: 30 },
    { wch: 12 },
    { wch: 20 },
    { wch: 14 },
    { wch: 12 },
  ];

  return worksheet;
}

export function summaryWorkbook(report: ReportResponse) {
  const data = [
    ["ReceiveFlow - End-of-Day Summary"],
    [`Report Date: ${report.date}`],
    [],
    ["Summary", "Value"],
    ...summaryTableRows(report),
  ];

  const worksheet = XLSX.utils.aoa_to_sheet(data);

  worksheet["!cols"] = [{ wch: 34 }, { wch: 18 }];

  const workbook = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(workbook, worksheet, "Summary");
  XLSX.utils.book_append_sheet(workbook, notReceivedSheet(report), NOT_RECEIVED_SHEET);

  return workbook;
}

export function discrepancyWorkbook(report: ReportResponse) {
  const discrepancyRows = report.rows.filter(isDiscrepancy);

  const data = [
    ["ReceiveFlow - Discrepancy Summary"],
    [`Report Date: ${report.date}`],
    [],
    [...DISCREPANCY_COLUMNS],
    ...discrepancyRows.map((row) => discrepancyRowValues(row)),
  ];

  const worksheet = XLSX.utils.aoa_to_sheet(data);

  worksheet["!cols"] = [
    { wch: 15 },
    { wch: 25 },
    { wch: 15 },
    { wch: 30 },
    { wch: 12 },
    { wch: 16 },
    { wch: 18 },
    { wch: 12 },
    { wch: 12 },
    { wch: 25 },
    { wch: 25 },
  ];

  const workbook = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(workbook, worksheet, "Discrepancies");
  XLSX.utils.book_append_sheet(workbook, notReceivedSheet(report), NOT_RECEIVED_SHEET);

  return workbook;
}

export function fullReportWorkbook(report: ReportResponse, formatDateTime: FormatDateTime) {
  const data = [
    ["ReceiveFlow - Full Receiving Report"],
    [`Report Date: ${report.date}`],
    [],
    [...FULL_REPORT_COLUMNS],
    // An empty EP Kasser is "" (an empty cell), never 0.
    ...report.rows.map((row) => fullReportRowValues(row, formatDateTime)),
  ];

  const worksheet = XLSX.utils.aoa_to_sheet(data);

  worksheet["!cols"] = [
    { wch: 15 },
    { wch: 25 },
    { wch: 15 },
    { wch: 30 },
    { wch: 12 },
    { wch: 16 },
    { wch: 18 },
    { wch: 12 },
    { wch: 12 },
    { wch: 25 },
    { wch: 25 },
    { wch: 12 },
    { wch: 22 },
  ];

  const workbook = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(workbook, worksheet, "Full Receiving Report");
  XLSX.utils.book_append_sheet(workbook, notReceivedSheet(report), NOT_RECEIVED_SHEET);

  return workbook;
}

// ---------- PDF ----------

type PdfWithTable = jsPDF & { lastAutoTable?: { finalY: number } };

// The "Not Received" section, below the existing table (on a new page when
// there is no room left for the heading and a few lines).
function addNotReceivedSection(pdf: jsPDF, report: ReportResponse, fontSize: number) {
  const lines = notReceivedLines(report);
  const totals = notReceivedTotals(lines);
  const pageHeight = pdf.internal.pageSize.getHeight();
  const pageWidth = pdf.internal.pageSize.getWidth();

  let y = ((pdf as PdfWithTable).lastAutoTable?.finalY ?? 36) + 12;

  if (y > pageHeight - 50) {
    pdf.addPage();
    y = 20;
  }

  pdf.setFontSize(14);
  pdf.text(NOT_RECEIVED_TITLE, 14, y);

  pdf.setFontSize(9);
  const explanation: string[] = pdf.splitTextToSize(NOT_RECEIVED_EXPLANATION, pageWidth - 28);
  pdf.text(explanation, 14, y + 6);
  y += 6 + explanation.length * 4;

  pdf.text(`Lines: ${totals.lines}, outstanding quantity: ${totals.outstanding}`, 14, y + 2);

  if (lines.length === 0) {
    pdf.text(NO_NOT_RECEIVED_TEXT, 14, y + 8);
    return;
  }

  autoTable(pdf, {
    startY: y + 6,
    head: [[...NOT_RECEIVED_COLUMNS]],
    body: lines.map(notReceivedRowValues),
    styles: {
      fontSize,
    },
  });
}

export function summaryPdf(report: ReportResponse) {
  const pdf = new jsPDF();

  pdf.setFontSize(18);
  pdf.text("ReceiveFlow - End-of-Day Summary", 14, 20);

  pdf.setFontSize(11);
  pdf.text(`Report Date: ${report.date}`, 14, 28);

  autoTable(pdf, {
    startY: 38,
    head: [["Summary", "Value"]],
    body: summaryTableRows(report),
  });

  addNotReceivedSection(pdf, report, 8);

  return pdf;
}

export function discrepancyPdf(report: ReportResponse) {
  const discrepancyRows = report.rows.filter(isDiscrepancy);

  const pdf = new jsPDF({
    orientation: "landscape",
  });

  pdf.setFontSize(18);
  pdf.text("ReceiveFlow - Discrepancy Summary", 14, 20);

  pdf.setFontSize(11);
  pdf.text(`Report Date: ${report.date}`, 14, 28);

  autoTable(pdf, {
    startY: 36,
    head: [[...DISCREPANCY_COLUMNS]],
    body: discrepancyRows.map((row) => discrepancyRowValues(row, "—")),
    styles: {
      fontSize: 8,
    },
  });

  addNotReceivedSection(pdf, report, 8);

  return pdf;
}

export function fullReportPdf(report: ReportResponse, formatDateTime: FormatDateTime) {
  const pdf = new jsPDF({
    orientation: "landscape",
  });

  pdf.setFontSize(18);
  pdf.text("ReceiveFlow - Full Receiving Report", 14, 20);

  pdf.setFontSize(11);
  pdf.text(`Report Date: ${report.date}`, 14, 28);

  autoTable(pdf, {
    startY: 36,
    head: [[...FULL_REPORT_COLUMNS]],
    // An empty EP Kasser is "" (an empty cell), never 0.
    body: report.rows.map((row) => fullReportRowValues(row, formatDateTime, "—")),
    styles: {
      fontSize: 7,
    },
  });

  addNotReceivedSection(pdf, report, 7);

  return pdf;
}
