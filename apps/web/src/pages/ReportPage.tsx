import { useState } from "react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/api/client";
import * as XLSX from "xlsx";
import type { jsPDF } from "jspdf";
import {
  copenhagenDate,
  deliveryHistoryRows,
  deliveryResult,
  DISCREPANCY_NOTE,
  epKasserCell,
  formatSignedDifference,
  isDiscrepancy,
  LINE_RESULTS_COLUMNS,
  LINE_RESULTS_EXPLANATION,
  LINE_RESULTS_TITLE,
  lineResults,
  NO_NOT_RECEIVED_TEXT,
  NOT_RECEIVED_EXPLANATION,
  NOT_RECEIVED_TITLE,
  notReceivedLines,
  notReceivedTotals,
  outstandingBefore,
  summaryTableRows,
  TOTAL_DELIVERED_LABEL,
  TOTAL_DELIVERED_NOTE,
  type ReportResponse,
} from "@/report/reportRows";
import {
  discrepancyPdf,
  discrepancyWorkbook,
  fullReportPdf,
  fullReportWorkbook,
  summaryPdf,
  summaryWorkbook,
} from "@/report/reportExports";

function ReportPage() {
  // The report day is a Copenhagen day (see the API), so default to today
  // in Copenhagen rather than the UTC date.
  const [date, setDate] = useState(() => copenhagenDate());

  const [report, setReport] = useState<ReportResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [showFullReport, setShowFullReport] = useState(false);

  async function generateReport() {
    try {
      setLoading(true);
      setError("");
      setShowFullReport(false);

      const response = await apiFetch(`/receivings/report?date=${date}`);

      if (!response.ok) {
        const errorData = await response.json().catch(() => null);

        throw new Error(errorData?.error || "Failed to generate report");
      }

      const data: ReportResponse = await response.json();

      setReport(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to generate report",
      );
    } finally {
      setLoading(false);
    }
  }

  function formatDateTime(value: string) {
    return new Date(value).toLocaleString();
  }

  // The files are built in report/reportExports.ts (existing content plus
  // the "Expected, Not Entered" lines); here they are only named and saved.
  function runExport(failureMessage: string, save: (current: ReportResponse) => void) {
    if (!report) {
      return;
    }

    try {
      setExporting(true);
      save(report);
    } catch (err) {
      alert(err instanceof Error ? err.message : failureMessage);
    } finally {
      setExporting(false);
    }
  }

  function saveWorkbook(workbook: XLSX.WorkBook, fileName: string) {
    XLSX.writeFile(workbook, fileName);
  }

  function savePdf(pdf: jsPDF, fileName: string) {
    pdf.save(fileName);
  }

  function exportSummaryExcel() {
    runExport("Failed to export summary Excel file.", (current) =>
      saveWorkbook(summaryWorkbook(current), `ReceiveFlow_Summary_${current.date}.xlsx`),
    );
  }

  function exportDiscrepanciesExcel() {
    runExport("Failed to export discrepancies Excel file.", (current) =>
      saveWorkbook(discrepancyWorkbook(current), `ReceiveFlow_Discrepancies_${current.date}.xlsx`),
    );
  }

  function exportFullReportExcel() {
    runExport("Failed to export full report Excel file.", (current) =>
      saveWorkbook(
        fullReportWorkbook(current, formatDateTime),
        `ReceiveFlow_Full_Report_${current.date}.xlsx`,
      ),
    );
  }

  function exportSummaryPdf() {
    runExport("Failed to export summary PDF.", (current) =>
      savePdf(summaryPdf(current), `ReceiveFlow_Summary_${current.date}.pdf`),
    );
  }

  function exportDiscrepanciesPdf() {
    runExport("Failed to export discrepancies PDF.", (current) =>
      savePdf(discrepancyPdf(current), `ReceiveFlow_Discrepancies_${current.date}.pdf`),
    );
  }

  function exportFullReportPdf() {
    runExport("Failed to export full report PDF.", (current) =>
      savePdf(fullReportPdf(current, formatDateTime), `ReceiveFlow_Full_Report_${current.date}.pdf`),
    );
  }

  // Lines with a discrepancy: all their deliveries of the day, also those
  // without a discrepancy, and each line's cumulative result.
  const discrepancyRows = report ? deliveryHistoryRows(report) : [];
  const discrepancyLineResults = lineResults(discrepancyRows);
  const notReceived = report ? notReceivedLines(report) : [];
  const notReceivedTotal = notReceivedTotals(notReceived);

  return (
    <div>
      {/* Header */}
      <div>
        <h1 className="text-3xl font-bold">End-of-Day Report</h1>

        <p className="mt-2 text-sm text-muted-foreground">
          Review receiving activity and discrepancies for a selected day.
        </p>
      </div>

      {/* Date Selection */}
      <div className="mt-6 flex flex-wrap items-end gap-3">
        <div>
          <label
            htmlFor="report-date"
            className="mb-2 block text-sm font-medium"
          >
            Report Date
          </label>

          <input
            id="report-date"
            type="date"
            value={date}
            onChange={(event) => setDate(event.target.value)}
            className="h-10 rounded-md border bg-background px-3 text-sm"
          />
        </div>

        <Button
          type="button"
          onClick={generateReport}
          disabled={loading || !date}
        >
          {loading ? "Generating..." : "Generate Report"}
        </Button>
      </div>

      {/* Error */}
      {error && <p className="mt-6 text-sm text-destructive">{error}</p>}

      {/* Report */}
      {report && !error && (
        <div className="mt-8">
          {/* Summary Cards */}
          {/* Same figures as the summary exports: the existing five, then
              the not-received lines and their outstanding quantity. */}
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
            {summaryTableRows(report).map(([label, value]) => (
              <div key={label} className="rounded-lg border p-4">
                <p className="text-sm text-muted-foreground">{label}</p>

                <p className="mt-1 text-2xl font-bold">{value}</p>

                {label === TOTAL_DELIVERED_LABEL && (
                  <p className="mt-1 text-xs text-muted-foreground">{TOTAL_DELIVERED_NOTE}</p>
                )}
              </div>
            ))}
          </div>

          {/* Discrepancy Summary View */}
          {!showFullReport && (
            <div className="mt-8">
              <div className="mb-4 flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                <div>
                  <h2 className="text-xl font-semibold">Discrepancy Summary</h2>

                  <p className="mt-1 text-sm text-muted-foreground">
                    Every delivery on this date of PO lines with a
                    discrepancy, in the order they were saved, including
                    deliveries without a discrepancy (for example one that
                    completed the outstanding quantity).
                  </p>

                  <p className="mt-1 text-sm font-medium">{DISCREPANCY_NOTE}</p>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowFullReport(true)}
                >
                  Show Full Receiving Report
                </Button>
              </div>

              {discrepancyRows.length === 0 ? (
                <div className="rounded-lg border p-8 text-center">
                  <p className="font-medium">No discrepancies found.</p>

                  <p className="mt-2 text-sm text-muted-foreground">
                    All receiving records for this date match the expected
                    quantities.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/40">
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          PO Number
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Supplier
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Article
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Product
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Ordered
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Received Before
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Outstanding Before
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Delivered
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Difference
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Reason Code
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Action Required
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Delivery Result
                        </th>
                      </tr>
                    </thead>

                    <tbody>
                      {discrepancyRows.map((row) => (
                        <tr
                          key={`${row.receivingId}-${row.purchaseOrderItemId}`}
                          className={`border-b last:border-0 hover:bg-muted/30 ${
                            isDiscrepancy(row) ? "" : "text-muted-foreground"
                          }`}
                        >
                          <td className="whitespace-nowrap px-3 py-2 font-medium">
                            {row.poNumber}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.supplier}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.articleNumber}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.product}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.quantityOrdered}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.previouslyReceived}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {outstandingBefore(row)}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.quantityReceived}
                          </td>

                          <td
                            className={`px-3 py-2 text-right font-semibold ${
                              row.difference < 0
                                ? "text-destructive"
                                : row.difference > 0
                                  ? "text-green-600"
                                  : "text-muted-foreground"
                            }`}
                          >
                            {formatSignedDifference(row.difference)}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.reasonCode ?? "—"}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.actionStatus ?? "—"}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2 font-medium">
                            {deliveryResult(row)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Cumulative result of each line above */}
              {discrepancyLineResults.length > 0 && (
                <div className="mt-6">
                  <h3 className="text-lg font-semibold">{LINE_RESULTS_TITLE}</h3>

                  <p className="mt-1 text-sm text-muted-foreground">{LINE_RESULTS_EXPLANATION}</p>

                  <div className="mt-3 overflow-x-auto rounded-lg border">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b bg-muted/40">
                          {LINE_RESULTS_COLUMNS.map((name, index) => (
                            <th
                              key={name}
                              className={`whitespace-nowrap px-3 py-3 font-medium ${
                                index < 4 ? "text-left" : "text-right"
                              }`}
                            >
                              {name}
                            </th>
                          ))}
                        </tr>
                      </thead>

                      <tbody>
                        {discrepancyLineResults.map((result) => (
                          <tr
                            key={`${result.poNumber}-${result.articleNumber}`}
                            className="border-b last:border-0 hover:bg-muted/30"
                          >
                            <td className="whitespace-nowrap px-3 py-2 font-medium">{result.poNumber}</td>
                            <td className="whitespace-nowrap px-3 py-2">{result.supplier}</td>
                            <td className="whitespace-nowrap px-3 py-2">{result.articleNumber}</td>
                            <td className="whitespace-nowrap px-3 py-2">{result.product}</td>
                            <td className="px-3 py-2 text-right">{result.quantityOrdered}</td>
                            <td className="px-3 py-2 text-right">{result.totalReceived}</td>
                            <td className="px-3 py-2 text-right font-semibold">{result.finalOutstanding}</td>
                            <td
                              className={`px-3 py-2 text-right font-semibold ${
                                result.finalDifference < 0
                                  ? "text-destructive"
                                  : result.finalDifference > 0
                                    ? "text-green-600"
                                    : "text-muted-foreground"
                              }`}
                            >
                              {formatSignedDifference(result.finalDifference)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Full Receiving Report View */}
          {showFullReport && (
            <div className="mt-8">
              <div className="mb-4 flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                <div>
                  <h2 className="text-xl font-semibold">
                    Full Receiving Report
                  </h2>

                  <p className="mt-1 text-sm text-muted-foreground">
                    All receiving records for {report.date}.
                  </p>

                  <p className="mt-1 text-sm font-medium">{DISCREPANCY_NOTE}</p>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowFullReport(false)}
                >
                  Show Discrepancy Summary
                </Button>
              </div>

              {report.rows.length === 0 ? (
                <div className="rounded-lg border p-8 text-center">
                  <p className="font-medium">No receiving records found.</p>

                  <p className="mt-2 text-sm text-muted-foreground">
                    There were no receiving records for {report.date}.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/40">
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          PO Number
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Supplier
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Article
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Product
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Ordered
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Received Before
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Outstanding Before
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Delivered
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Difference
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Reason Code
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Action Required
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          EP Kasser
                        </th>

                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">
                          Received At
                        </th>
                      </tr>
                    </thead>

                    <tbody>
                      {report.rows.map((row) => (
                        <tr
                          key={`${row.receivingId}-${row.purchaseOrderItemId}`}
                          className="border-b last:border-0 hover:bg-muted/30"
                        >
                          <td className="whitespace-nowrap px-3 py-2 font-medium">
                            {row.poNumber}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.supplier}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.articleNumber}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.product}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.quantityOrdered}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.previouslyReceived}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {outstandingBefore(row)}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {row.quantityReceived}
                          </td>

                          <td
                            className={`px-3 py-2 text-right font-semibold ${
                              row.difference < 0
                                ? "text-destructive"
                                : row.difference > 0
                                  ? "text-green-600"
                                  : "text-muted-foreground"
                            }`}
                          >
                            {formatSignedDifference(row.difference)}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.reasonCode ?? "—"}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {row.actionStatus ?? "—"}
                          </td>

                          <td className="px-3 py-2 text-right">
                            {epKasserCell(row.epCount)}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2">
                            {formatDateTime(row.receivedAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Expected, Not Entered: expected lines with nothing entered on this date.
              Shown in both views; separate from the delivery rows above (a
              line entered as 0 is a delivery row, with its reason and action). */}
          <div className="mt-8">
            <h2 className="text-xl font-semibold">{NOT_RECEIVED_TITLE}</h2>

            <p className="mt-1 text-sm text-muted-foreground">{NOT_RECEIVED_EXPLANATION}</p>

            {notReceived.length === 0 ? (
              <div className="mt-4 rounded-lg border p-8 text-center">
                <p className="font-medium">{NO_NOT_RECEIVED_TEXT}</p>
              </div>
            ) : (
              <>
                <p className="mt-2 text-sm">
                  {notReceivedTotal.lines} line{notReceivedTotal.lines === 1 ? "" : "s"}, outstanding
                  now {notReceivedTotal.outstanding}.
                </p>

                <div className="mt-4 overflow-x-auto rounded-lg border">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/40">
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">PO Number</th>
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Supplier</th>
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Article</th>
                        <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Product</th>
                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Ordered</th>
                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">
                          Previously Received
                        </th>
                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Outstanding Now</th>
                        <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Delivered</th>
                      </tr>
                    </thead>

                    <tbody>
                      {notReceived.map((line) => (
                        <tr key={line.purchaseOrderItemId} className="border-b last:border-0 hover:bg-muted/30">
                          <td className="whitespace-nowrap px-3 py-2 font-medium">{line.poNumber}</td>
                          <td className="whitespace-nowrap px-3 py-2">{line.supplier}</td>
                          <td className="whitespace-nowrap px-3 py-2">{line.articleNumber}</td>
                          <td className="whitespace-nowrap px-3 py-2">{line.product}</td>
                          <td className="px-3 py-2 text-right">{line.quantityOrdered}</td>
                          <td className="px-3 py-2 text-right">{line.previouslyReceived}</td>
                          <td className="px-3 py-2 text-right font-semibold">{line.quantityExpected}</td>
                          <td className="px-3 py-2 text-right text-muted-foreground">0</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Export Reports */}
          <div className="mt-8 rounded-lg border p-6">
            <h2 className="text-xl font-semibold">Export Reports</h2>

            <p className="mt-1 text-sm text-muted-foreground">
              Choose the report and file format you want to export.
            </p>

            <div className="mt-6 space-y-6">
              {/* Summary */}
              <div>
                <h3 className="font-medium">Summary</h3>

                <div className="mt-3 flex flex-wrap gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportSummaryExcel}
                    disabled={exporting}
                  >
                    Export Excel
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportSummaryPdf}
                    disabled={exporting}
                  >
                    Export PDF
                  </Button>
                </div>
              </div>

              {/* Discrepancies */}
              <div>
                <h3 className="font-medium">Discrepancies</h3>

                <div className="mt-3 flex flex-wrap gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportDiscrepanciesExcel}
                    disabled={exporting}
                  >
                    Export Excel
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportDiscrepanciesPdf}
                    disabled={exporting}
                  >
                    Export PDF
                  </Button>
                </div>
              </div>

              {/* Full Report */}
              <div>
                <h3 className="font-medium">Full Receiving Report</h3>

                <div className="mt-3 flex flex-wrap gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportFullReportExcel}
                    disabled={exporting}
                  >
                    Export Excel
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={exportFullReportPdf}
                    disabled={exporting}
                  >
                    Export PDF
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ReportPage;
