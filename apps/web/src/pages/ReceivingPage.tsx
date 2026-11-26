import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/api/client";
import {
  createReceiving,
  getOpenLines,
  ReceivingRequestError,
  type OpenLine,
} from "@/api/receivings";
import {
  ACTION_CODES,
  isValidEpCount,
  lineDifference,
  matchesSearch,
  parseEpCountInput,
  parseQuantityInput,
  reasonOptionsFor,
  validateLine,
  type LineEntry,
  type LineProblem,
} from "@/receiving/receivingRules";
import { scanMessageFor, selectScanTarget } from "@/receiving/scanSelection";
import { rejectedSaveNote, shouldReloadAfterSave } from "@/receiving/saveOutcome";

// Warehouse workflow (direct quantity entry, no boxes or conversions):
//   1. Scan an article number into the scanner field and press Enter
//      (scanners send Enter): the matching line is looked up on the server
//      and the cursor moves to its Delivered box. When the article is on
//      several open POs, the line with quantity outstanding and the earliest
//      expected delivery is chosen (see receiving/scanSelection.ts).
//      Optionally scan a PO number first: later article scans then stay on
//      that PO until Esc is pressed.
//   2. Type the total delivered quantity and press Enter. A matching quantity
//      sends the cursor back to the scanner; a discrepancy sends it to Reason
//      and then Action first.
//   3. "Save Receiving" saves every entered line, one receiving per PO.

// One table row: an open PO line plus what the employee has entered.
type Row = OpenLine & LineEntry & { difference: number | null; problem: LineProblem | null };

const EMPTY_ENTRY: LineEntry = { quantityReceived: null, reasonCode: "", actionStatus: "" };

// A PO whose last save had an uncertain outcome (it may already be saved).
type UncertainPo = { purchaseOrderId: number; poNumber: string };

type SaveMessageLine = {
  text: string;
  // The line needs the user's attention (something was not saved or is wrong).
  issue?: boolean;
  // The uncertain or skipped PO this line is about, so these lines can be
  // removed when the user confirms that its delivery was already saved.
  uncertainPoId?: number;
};

type SaveMessage = {
  kind: "success" | "error";
  lines: SaveMessageLine[];
};

const KEPT_ENTRIES_NOTE =
  "Entries of purchase orders that were not saved are kept. Purchase orders listed as saved have been cleared and will not be sent again.";

// The API refuses longer searches.
const MAX_SEARCH_LENGTH = 100;

// Why a PO whose save was uncertain is no longer in the table after a reload.
// `status` is the PO's current status, or null/undefined when it could not
// be loaded.
function closedPurchaseOrderText(poNumber: string, status: string | null | undefined) {
  if (status === "RECEIVED") {
    return `${poNumber} is now fully received, so it has been removed from the list and cannot be received again. The earlier save was most likely recorded; check the end-of-day report if you need to be sure.`;
  }

  if (status) {
    return `${poNumber} is no longer open for receiving (status: ${status}), so it has been removed from the list and cannot be sent again.`;
  }

  return `${poNumber} is no longer open for receiving, so it has been removed from the list and cannot be sent again. Check the end-of-day report to see whether the earlier save was recorded.`;
}

// The current status of POs that are no longer in the open lines, for the
// uncertain-save notice. A PO that cannot be loaded gets null.
async function loadPurchaseOrderStatuses(purchaseOrderIds: number[]) {
  const statuses: Record<number, string | null> = {};

  await Promise.all(
    purchaseOrderIds.map(async (id) => {
      try {
        const response = await apiFetch(`/purchase-orders/${id}`);
        statuses[id] = response.ok ? ((await response.json())?.status ?? null) : null;
      } catch {
        statuses[id] = null;
      }
    }),
  );

  return statuses;
}

// The element id of a line's Delivered, Reason or Action field.
function fieldId(lineId: number, field: LineProblem["field"]) {
  return `receiving-${field}-${lineId}`;
}

function formatDifference(difference: number | null) {
  if (difference === null) {
    return "";
  }

  return difference > 0 ? `+${difference}` : String(difference);
}

function differenceClass(difference: number | null) {
  if (difference === null || difference === 0) {
    return "text-muted-foreground";
  }

  return difference < 0 ? "text-destructive" : "text-amber-600";
}

function ReceivingPage() {
  // Open PO lines from GET /receivings/open-lines, with received so far.
  const [lines, setLines] = useState<OpenLine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // The scanner / search field. Typing filters the table straight away;
  // Enter (sent by the scanner) also looks the text up on the server.
  const [search, setSearch] = useState("");
  const [scanMessage, setScanMessage] = useState<{
    kind: "info" | "warning" | "error";
    text: string;
  } | null>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [showOnlyEntered, setShowOnlyEntered] = useState(false);

  // PO-first scanning: the PO number scanned last. While set, the table and
  // article scans are limited to this PO. Esc (or Clear) removes it.
  const [activePoNumber, setActivePoNumber] = useState<string | null>(null);

  // The line being entered (selected by a scan or by clicking into its
  // Delivered box). Its PO and article are shown next to the Delivered box.
  const [selectedLineId, setSelectedLineId] = useState<number | null>(null);

  const [saving, setSaving] = useState(false);

  const [entryMode, setEntryMode] = useState<"manual" | "import">("manual");

  // EP Kasser count per PO.
  // null means that the employee has not entered a value yet (sent as null).
  const [epCounts, setEpCounts] = useState<Record<number, number | null>>({});

  // What the employee has entered, per PO line id. Kept when the table is
  // filtered or reloaded, until the line's PO is saved.
  const [entries, setEntries] = useState<Record<number, LineEntry>>({});

  // Result of the last save attempt, shown above the Save button.
  const [saveMessage, setSaveMessage] = useState<SaveMessage | null>(null);

  // Set synchronously when a save starts, so a second save can't start
  // before React has re-rendered the disabled button.
  const saveInFlight = useRef(false);

  // True when a reload failed after a save: the quantities on screen may be
  // out of date, so saving is paused until a reload succeeds.
  const [dataIsStale, setDataIsStale] = useState(false);
  const [reloading, setReloading] = useState(false);

  // POs whose last save had an uncertain outcome. They are skipped when
  // saving until the user explicitly confirms that they checked "Received so
  // far" (the confirmation notice above the Save button).
  const [uncertainPos, setUncertainPos] = useState<UncertainPo[]>([]);
  const uncertainPoIds = uncertainPos.map((po) => po.purchaseOrderId);

  // Current status of uncertain POs that are no longer open.
  const [closedStatuses, setClosedStatuses] = useState<Record<number, string | null>>({});

  // The scanner field. The per-line fields are found by their id
  // (fieldId below) when the keyboard workflow moves the cursor.
  const scannerRef = useRef<HTMLInputElement>(null);

  // Load the open PO lines.
  useEffect(() => {
    async function loadOpenLines() {
      try {
        setLoading(true);
        setError("");
        setLines(await getOpenLines());
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to fetch open purchase order lines");
      } finally {
        setLoading(false);
      }
    }

    loadOpenLines();
  }, []);

  // Every open line with its entry, difference and current problem.
  const rows: Row[] = useMemo(
    () =>
      lines.map((line) => {
        const entry = entries[line.purchaseOrderItemId] ?? EMPTY_ENTRY;

        return {
          ...line,
          ...entry,
          difference: lineDifference(entry.quantityReceived, line.quantityExpected),
          problem: validateLine(entry, line.quantityExpected),
        };
      }),
    [lines, entries],
  );

  const visibleRows = useMemo(
    () =>
      rows.filter(
        (row) =>
          matchesSearch(row, search) &&
          (!activePoNumber || row.poNumber === activePoNumber) &&
          (!showOnlyEntered || row.quantityReceived !== null),
      ),
    [rows, search, activePoNumber, showOnlyEntered],
  );

  // Save sends every entered line, also those hidden by the current search.
  const enteredRows = rows.filter((row) => row.quantityReceived !== null);
  const enteredPoCount = new Set(enteredRows.map((row) => row.purchaseOrderId)).size;

  const totalExpected = enteredRows.reduce((total, row) => total + row.quantityExpected, 0);
  const totalDelivered = enteredRows.reduce((total, row) => total + (row.quantityReceived ?? 0), 0);
  const totalDifference = totalDelivered - totalExpected;

  // ---------- Focus helpers ----------

  function focusScanner() {
    scannerRef.current?.focus();
    // Selected, so the next scan replaces the previous text.
    scannerRef.current?.select();
  }

  // Called from event handlers only (after React has rendered the line).
  function focusField(lineId: number, field: LineProblem["field"]) {
    const element = document.getElementById(fieldId(lineId, field));

    element?.focus();
    if (element instanceof HTMLInputElement) {
      element.select();
    }
  }

  // ---------- Editing ----------

  function updateEntry(lineId: number, change: Partial<LineEntry>) {
    setEntries((current) => ({
      ...current,
      [lineId]: { ...(current[lineId] ?? EMPTY_ENTRY), ...change },
    }));
  }

  // Update EP Kasser for a PO. Empty stays null.
  function updateEpCount(purchaseOrderId: number, value: string) {
    setEpCounts((current) => ({
      ...current,
      [purchaseOrderId]: parseEpCountInput(value),
    }));
  }

  function clearEntriesOfPo(purchaseOrderId: number) {
    const lineIds = new Set(
      lines.filter((line) => line.purchaseOrderId === purchaseOrderId).map((line) => line.purchaseOrderItemId),
    );

    setEntries((current) =>
      Object.fromEntries(Object.entries(current).filter(([lineId]) => !lineIds.has(Number(lineId)))),
    );

    setEpCounts((current) => {
      const next = { ...current };
      delete next[purchaseOrderId];
      return next;
    });
  }

  // Enter in Delivered, Reason or Action: move to the field that still needs
  // something, or back to the scanner when the line is complete.
  function handleLineEnter(event: KeyboardEvent, row: Row) {
    if (event.key !== "Enter") {
      return;
    }

    event.preventDefault();

    if (row.quantityReceived === null || !row.problem) {
      focusScanner();
      return;
    }

    focusField(row.purchaseOrderItemId, row.problem.field);
  }

  // ---------- Scanning ----------

  // Enter in the scanner field: look the text up on the server (fresh
  // received-so-far figures), merge the result into the table and move the
  // cursor to the first matching line that has nothing entered yet.
  async function handleScan(event: KeyboardEvent<HTMLInputElement>) {
    // Esc leaves PO-first scanning: article scans search all POs again.
    if (event.key === "Escape" && activePoNumber) {
      event.preventDefault();
      clearActivePo();
      return;
    }

    if (event.key !== "Enter") {
      return;
    }

    event.preventDefault();
    const term = search.trim();

    if (!term || lookingUp) {
      return;
    }

    if (term.length > MAX_SEARCH_LENGTH) {
      setScanMessage({ kind: "error", text: `Search for at most ${MAX_SEARCH_LENGTH} characters.` });
      return;
    }

    setLookingUp(true);
    setScanMessage(null);

    let matches: OpenLine[];
    let lookupFailed = false;

    try {
      const found = await getOpenLines(term);
      const foundIds = new Set(found.map((line) => line.purchaseOrderItemId));

      // Committed synchronously, so the matching input exists before focus.
      flushSync(() => {
        setShowOnlyEntered(false);
        setLines((current) => [
          ...current.filter((line) => !foundIds.has(line.purchaseOrderItemId)),
          ...found,
        ].sort(
          (a, b) =>
            a.poNumber.localeCompare(b.poNumber) || a.purchaseOrderItemId - b.purchaseOrderItemId,
        ));
      });
      matches = found;
    } catch {
      // The server could not be asked; use the lines already loaded.
      flushSync(() => setShowOnlyEntered(false));
      matches = lines.filter((line) => matchesSearch(line, term));
      lookupFailed = true;
    } finally {
      setLookingUp(false);
    }

    // Which line (or PO) the scan selects: see receiving/scanSelection.ts.
    const result = selectScanTarget(matches, term, activePoNumber);
    const lookupNote = lookupFailed
      ? "The latest quantities could not be loaded for this search; using the lines already on screen."
      : null;

    function showMessage(message: ReturnType<typeof scanMessageFor>) {
      setScanMessage(
        lookupNote
          ? { kind: "error", text: [lookupNote, message?.text].filter(Boolean).join(" ") }
          : message,
      );
    }

    if (result.kind === "po") {
      // PO-first scanning: show this PO's lines and wait for an article scan.
      flushSync(() => {
        setActivePoNumber(result.poNumber);
        setSearch("");
        setSelectedLineId(null);
      });
      showMessage(scanMessageFor(result, term, activePoNumber));
      focusScanner();
      return;
    }

    if (result.kind === "none") {
      setSelectedLineId(null);
      showMessage(scanMessageFor(result, term, activePoNumber));
      focusScanner();
      return;
    }

    const { target } = result;
    const alreadyEntered = (entries[target.purchaseOrderItemId] ?? EMPTY_ENTRY).quantityReceived;

    flushSync(() => setSelectedLineId(target.purchaseOrderItemId));
    showMessage(scanMessageFor(result, term, activePoNumber, alreadyEntered));
    focusField(target.purchaseOrderItemId, "quantity");
  }

  function clearActivePo() {
    setActivePoNumber(null);
    setSelectedLineId(null);
    setScanMessage(null);
    focusScanner();
  }

  // ---------- Uncertain saves ----------

  // Called only from the explicit buttons in the uncertain-PO notice
  // ("was not saved", "It was saved" or Dismiss); editing quantities never
  // unblocks a PO.
  function clearUncertain(purchaseOrderId: number) {
    setUncertainPos((current) => current.filter((po) => po.purchaseOrderId !== purchaseOrderId));
  }

  // The user checked "Received so far" and found that the uncertain delivery
  // was already recorded: discard this PO's unsent entries (quantities,
  // reasons, actions and EP Kasser) and unblock it. Only form state changes
  // here; nothing is sent to the API.
  function clearSavedUncertain(purchaseOrderId: number, poNumber: string) {
    clearEntriesOfPo(purchaseOrderId);
    clearUncertain(purchaseOrderId);

    // Keep the rest of the last save message (for example which other POs
    // were saved), but drop this PO's uncertain/skipped lines, which no longer
    // apply. The "entries are kept" note and the error style remain only while
    // another issue is still listed.
    setSaveMessage((current) => {
      const remaining = (current?.lines ?? []).filter(
        (line) => line.uncertainPoId !== purchaseOrderId && line.text !== KEPT_ENTRIES_NOTE,
      );
      const otherIssues = remaining.some((line) => line.issue);

      return {
        kind: otherIssues ? "error" : "success",
        lines: [
          ...remaining,
          {
            text: `${poNumber}: entries cleared. The earlier save was already recorded, so nothing was sent again.`,
          },
          ...(otherIssues ? [{ text: KEPT_ENTRIES_NOTE }] : []),
        ],
      };
    });
  }

  // ---------- Reloading ----------

  // Reload the open lines without hiding the table. Only a successful reload
  // clears the stale-data flag. POs in `statusIds` (uncertain or rejected
  // saves) that are no longer open get their current status looked up for
  // the messages. Entries are kept by line id, so they survive the reload and
  // their differences and problems are recalculated from the fresh figures.
  // Returns the loaded lines.
  async function reloadReceivingData(statusIds: number[]) {
    const freshLines = await getOpenLines();
    const missing = statusIds.filter(
      (id) => !freshLines.some((line) => line.purchaseOrderId === id),
    );
    const statuses = missing.length > 0 ? await loadPurchaseOrderStatuses(missing) : {};

    setLines(freshLines);
    setClosedStatuses((current) => ({ ...current, ...statuses }));
    // A PO selected by PO-first scanning that is no longer open is dropped.
    setActivePoNumber((current) =>
      current && freshLines.some((line) => line.poNumber === current) ? current : null,
    );
    setDataIsStale(false);

    return { lines: freshLines, statuses };
  }

  // The "Reload data" button shown while data is stale.
  async function handleManualReload() {
    if (reloading) {
      return;
    }

    setReloading(true);

    try {
      await reloadReceivingData(uncertainPoIds);
    } catch {
      // Still stale; the notice stays visible with its Reload button.
    } finally {
      setReloading(false);
    }
  }

  // ---------- Saving ----------

  // Entry point for the Save button. The ref blocks a second save at once,
  // even before React has re-rendered with `saving` set.
  async function handleSaveReceiving() {
    if (saveInFlight.current || saving || dataIsStale) {
      return;
    }

    saveInFlight.current = true;

    try {
      await saveReceiving();
    } finally {
      saveInFlight.current = false;
    }
  }

  // Save one PO at a time. Each PO's entries are cleared as soon as it is
  // saved, so pressing Save again doesn't send that delivery a second time.
  async function saveReceiving() {
    setSaveMessage(null);

    if (enteredRows.length === 0) {
      setSaveMessage({
        kind: "error",
        lines: [{ text: "Enter at least one delivered quantity.", issue: true }],
      });
      return;
    }

    // A PO whose last save had an uncertain outcome is skipped (not sent and
    // not validated) until the user has confirmed below that they checked its
    // "Received so far". All other POs are still saved.
    const skippedPoIds = [
      ...new Set(
        enteredRows
          .filter((row) => uncertainPoIds.includes(row.purchaseOrderId))
          .map((row) => row.purchaseOrderId),
      ),
    ];

    const rowsToSave = enteredRows.filter((row) => !uncertainPoIds.includes(row.purchaseOrderId));

    // One line per skipped PO, so each can be removed on its own later.
    const skippedLines: SaveMessageLine[] = skippedPoIds.map((purchaseOrderId) => ({
      text: `Skipped (not confirmed): ${
        enteredRows.find((row) => row.purchaseOrderId === purchaseOrderId)?.poNumber ??
        String(purchaseOrderId)
      }. An earlier save may already have recorded this delivery, so it is only sent after you check "Received so far" and confirm below.`,
      issue: true,
      uncertainPoId: purchaseOrderId,
    }));

    if (rowsToSave.length === 0) {
      setSaveMessage({
        kind: "error",
        lines: [{ text: "Nothing was saved." }, ...skippedLines],
      });
      return;
    }

    // 1. Check everything that will be sent. Nothing is sent if any row is invalid.
    const invalidRows = rowsToSave.filter((row) => row.problem);

    const purchaseOrderIds = [...new Set(rowsToSave.map((row) => row.purchaseOrderId))];

    const epCountErrors = purchaseOrderIds
      .filter((purchaseOrderId) => !isValidEpCount(epCounts[purchaseOrderId]))
      .map((purchaseOrderId) => {
        const poNumber = rowsToSave.find((row) => row.purchaseOrderId === purchaseOrderId)?.poNumber;
        return `${poNumber}: EP Kasser must be empty or a whole number of 0 or more.`;
      });

    if (invalidRows.length > 0 || epCountErrors.length > 0) {
      // Show the entered lines (also those hidden by the search), so every
      // highlighted problem is visible.
      setShowOnlyEntered(invalidRows.length > 0);
      setActivePoNumber(null);
      setSearch("");
      setSaveMessage({
        kind: "error",
        lines: [
          {
            text: `Nothing was saved. Please correct the highlighted rows${
              invalidRows.length > 0 ? ` (${invalidRows.length})` : ""
            }.`,
            issue: true,
          },
          ...epCountErrors.map((text) => ({ text, issue: true })),
          ...skippedLines,
        ],
      });
      return;
    }

    // 2. Save PO by PO, stopping at the first failure.
    const savedPoNumbers: string[] = [];
    let failure: {
      purchaseOrderId: number;
      poNumber: string;
      message: string;
      uncertain: boolean;
    } | null = null;
    let notAttempted: string[] = [];

    setSaving(true);

    try {
      for (const [index, purchaseOrderId] of purchaseOrderIds.entries()) {
        const poRows = rowsToSave.filter((row) => row.purchaseOrderId === purchaseOrderId);
        const poNumber = poRows[0].poNumber;

        try {
          await createReceiving({
            purchaseOrderId,
            epCount: epCounts[purchaseOrderId] ?? null,
            items: poRows.map((row) => ({
              purchaseOrderItemId: row.purchaseOrderItemId,
              quantityReceived: row.quantityReceived!,
              reasonCode: row.reasonCode || null,
              actionStatus: row.actionStatus || null,
            })),
          });
        } catch (err) {
          // Anything other than a definite rejection is treated as uncertain.
          failure = {
            purchaseOrderId,
            poNumber,
            message: err instanceof Error ? err.message : "Failed to save receiving.",
            uncertain: !(err instanceof ReceivingRequestError) || err.outcome === "unknown",
          };
          notAttempted = purchaseOrderIds
            .slice(index + 1)
            .map(
              (id) => rowsToSave.find((row) => row.purchaseOrderId === id)?.poNumber ?? String(id),
            );
          break;
        }

        // Saved: clear this PO's entries straight away.
        savedPoNumbers.push(poNumber);
        clearEntriesOfPo(purchaseOrderId);
      }

      // An uncertain PO is skipped by later saves until the user explicitly
      // confirms in the notice below whether it was saved; changing a delivered
      // quantity does not unblock it.
      const nextUncertainIds = [...uncertainPoIds];

      if (failure?.uncertain) {
        const { purchaseOrderId, poNumber } = failure;

        if (!nextUncertainIds.includes(purchaseOrderId)) {
          nextUncertainIds.push(purchaseOrderId);
        }

        setUncertainPos((current) =>
          current.some((po) => po.purchaseOrderId === purchaseOrderId)
            ? current
            : [...current, { purchaseOrderId, poNumber }],
        );
      }

      // 3. Reload so received quantities are current: after any successful
      //    save, after an uncertain one (it may have been saved), and after a
      //    definite rejection (the PO may have changed on the server).
      //    No automatic retry of the save itself.
      let reloadFailed = false;
      let reloaded: Awaited<ReturnType<typeof reloadReceivingData>> | null = null;
      const rejectedPoId = failure && !failure.uncertain ? failure.purchaseOrderId : null;

      if (
        shouldReloadAfterSave(
          savedPoNumbers.length,
          failure ? (failure.uncertain ? "uncertain" : "rejected") : null,
        )
      ) {
        try {
          reloaded = await reloadReceivingData(
            rejectedPoId === null ? nextUncertainIds : [...nextUncertainIds, rejectedPoId],
          );
        } catch {
          reloadFailed = true;
          setDataIsStale(true);
        }
      }

      const messageLines: SaveMessageLine[] = [];

      if (savedPoNumbers.length > 0) {
        messageLines.push({ text: `Saved: ${savedPoNumbers.join(", ")}.` });
      }

      if (failure && !failure.uncertain) {
        const rejectedId = failure.purchaseOrderId;
        const stillOpen = reloaded?.lines.some((line) => line.purchaseOrderId === rejectedId);

        messageLines.push(
          {
            text: `Not saved: ${failure.poNumber}. ${failure.message}`,
            issue: true,
          },
          {
            text: rejectedSaveNote(
              failure.poNumber,
              reloadFailed ? "failed" : stillOpen ? "open" : "closed",
              reloaded?.statuses[rejectedId],
            ),
            issue: true,
          },
        );

        // Show every entered line (the rejected PO's included), so the
        // employee can review them against the reloaded figures.
        setActivePoNumber(null);
        setSearch("");
        setShowOnlyEntered(true);
      }

      if (failure?.uncertain) {
        const uncertainId = failure.purchaseOrderId;
        const stillOpen = reloaded?.lines.some((line) => line.purchaseOrderId === uncertainId);

        messageLines.push(
          {
            text: `Uncertain: ${failure.poNumber}. The result of this save is unknown (${failure.message}). It may already have been saved.`,
            issue: true,
            uncertainPoId: uncertainId,
          },
          {
            text: reloadFailed
              ? `Its entries are kept. It will not be sent again until the data has been reloaded and you have confirmed below that you checked its "Received so far".`
              : stillOpen
                ? `The latest data has been reloaded. Check its "Received so far" against the delivery. It will not be sent again until you confirm below.`
                : closedPurchaseOrderText(failure.poNumber, reloaded?.statuses[uncertainId]),
            issue: true,
            uncertainPoId: uncertainId,
          },
        );
      }

      if (failure && notAttempted.length > 0) {
        messageLines.push({ text: `Not attempted: ${notAttempted.join(", ")}.`, issue: true });
      }

      messageLines.push(...skippedLines);

      if (failure || skippedLines.length > 0) {
        messageLines.push({ text: KEPT_ENTRIES_NOTE });
      }

      if (!failure && skippedLines.length === 0) {
        setShowOnlyEntered(false);
      }

      setSaveMessage({
        kind: failure || reloadFailed || skippedLines.length > 0 ? "error" : "success",
        lines: messageLines,
      });
    } finally {
      setSaving(false);
    }
  }

  // The line's current problem, if it is in this field. Problems are shown
  // live under the field as soon as a quantity is entered, so the employee
  // sees what is still needed before pressing Save.
  function problemFor(row: Row, field: LineProblem["field"]) {
    return row.problem?.field === field ? row.problem.message : null;
  }

  return (
    <div>
      {/* Loading */}
      {loading && (
        <p className="mt-4 text-sm text-muted-foreground">Loading purchase orders...</p>
      )}

      {/* Error */}
      {error && <p className="mt-4 text-sm text-destructive">{error}</p>}

      {!loading && !error && (
        <>
          {/* Header */}
          <div>
            <h1 className="text-3xl font-bold">Receiving</h1>

            {/* Scan article / PO */}
            <div className="mt-6">
              <label htmlFor="scan-input" className="mb-2 block text-sm font-medium">
                Scan article or PO number
              </label>

              <input
                id="scan-input"
                ref={scannerRef}
                type="text"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setScanMessage(null);
                }}
                onKeyDown={handleScan}
                placeholder="Scan or type an article number or PO number, then press Enter..."
                maxLength={MAX_SEARCH_LENGTH}
                className="w-full rounded-md border px-3 py-2"
                autoComplete="off"
                autoFocus
              />

              <p className="mt-2 text-sm text-muted-foreground">
                Scan an article, type the total delivered quantity and press Enter. Fill in
                Reason and Action when the quantity differs from what is outstanding. Press
                Save Receiving when the delivery is complete. To receive on a specific PO,
                scan its PO number first, then its articles.
              </p>

              {lookingUp && (
                <p className="mt-2 text-sm text-muted-foreground">Looking up...</p>
              )}

              {activePoNumber && (
                <div className="mt-2 flex flex-wrap items-center gap-3 rounded-md border border-primary/40 bg-primary/5 px-3 py-2 text-sm">
                  <span>
                    Scanning on <strong>{activePoNumber}</strong> only. Article scans select a
                    line on this PO.
                  </span>
                  <Button type="button" variant="outline" size="sm" onClick={clearActivePo}>
                    Search all POs (Esc)
                  </Button>
                </div>
              )}

              {scanMessage && (
                <p
                  role={scanMessage.kind === "info" ? "status" : "alert"}
                  className={`mt-2 text-sm ${
                    scanMessage.kind === "error"
                      ? "text-destructive"
                      : scanMessage.kind === "warning"
                        ? "font-medium text-amber-700 dark:text-amber-400"
                        : "text-muted-foreground"
                  }`}
                >
                  {scanMessage.text}
                </p>
              )}
            </div>
          </div>

          {/* Entry Mode */}
          <div className="mt-6 inline-flex rounded-md border p-1">
            <Button
              type="button"
              variant={entryMode === "manual" ? "default" : "ghost"}
              onClick={() => setEntryMode("manual")}
            >
              Manual Entry
            </Button>

            <Button
              type="button"
              variant={entryMode === "import" ? "default" : "ghost"}
              onClick={() => setEntryMode("import")}
            >
              Excel / Qlik Import
            </Button>
          </div>

          {/* Manual Entry */}
          {entryMode === "manual" && (
            <div className="mt-8">
              <div className="rounded-lg border bg-background">
                {/* Table Header */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
                  <div>
                    <h2 className="text-lg font-semibold">Open purchase order lines</h2>

                    <p className="text-sm text-muted-foreground">
                      Only open and partially received purchase orders are shown.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                    <span>
                      Showing {visibleRows.length} of {rows.length} lines
                    </span>

                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={showOnlyEntered}
                        onChange={(event) => setShowOnlyEntered(event.target.checked)}
                      />
                      Only entered lines
                    </label>
                  </div>
                </div>

                {visibleRows.length === 0 ? (
                  <div className="p-12 text-center">
                    {rows.length === 0 ? (
                      <>
                        <p className="font-medium">No purchase orders available for receiving.</p>

                        <p className="mt-2 text-sm text-muted-foreground">
                          All current purchase orders have been fully received or are not ready
                          for receiving.
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="font-medium">No matching purchase order line found.</p>

                        <p className="mt-2 text-sm text-muted-foreground">
                          Try a different article number or PO number.
                        </p>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b bg-muted/40">
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">PO Number</th>
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Supplier</th>
                          <th className="whitespace-nowrap px-3 py-3 text-center font-medium">EP Kasser</th>
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Article</th>
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Product</th>
                          <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Ordered</th>
                          <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Received so far</th>
                          <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Outstanding</th>
                          <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Delivered</th>
                          <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Difference</th>
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Reason Code</th>
                          <th className="whitespace-nowrap px-3 py-3 text-left font-medium">Action</th>
                        </tr>
                      </thead>

                      <tbody>
                        {visibleRows.map((row, index) => {
                          const lineId = row.purchaseOrderItemId;
                          const previousRow = visibleRows[index - 1];
                          const isFirstRowOfPo =
                            !previousRow || previousRow.purchaseOrderId !== row.purchaseOrderId;

                          const isDiscrepancy = row.difference !== null && row.difference !== 0;
                          const needsAction =
                            isDiscrepancy || (row.quantityReceived !== null && row.reasonCode !== "");

                          const quantityProblem = problemFor(row, "quantity");
                          const reasonProblem = problemFor(row, "reason");
                          const actionProblem = problemFor(row, "action");

                          // Keep a stored reason visible even if it no longer
                          // fits after the quantity changed (it is then flagged).
                          const reasonOptions = reasonOptionsFor(row.difference);
                          const extraReason =
                            row.reasonCode && !(reasonOptions as readonly string[]).includes(row.reasonCode)
                              ? row.reasonCode
                              : null;

                          return (
                            <tr
                              key={lineId}
                              className={`border-b last:border-0 ${
                                selectedLineId === lineId
                                  ? "outline-2 -outline-offset-2 outline-primary"
                                  : ""
                              } ${
                                row.difference === null || row.difference === 0
                                  ? "hover:bg-muted/30"
                                  : row.difference < 0
                                    ? "bg-destructive/5"
                                    : "bg-amber-500/10"
                              }`}
                            >
                              {/* PO Number */}
                              <td className="whitespace-nowrap px-3 py-2 font-medium">
                                {isFirstRowOfPo ? row.poNumber : ""}
                              </td>

                              {/* Supplier */}
                              <td className="whitespace-nowrap px-3 py-2">
                                {isFirstRowOfPo ? row.supplierName : ""}
                              </td>

                              {/* EP Kasser (does not affect any quantity) */}
                              <td className="px-3 py-2 text-center">
                                {isFirstRowOfPo ? (
                                  <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    inputMode="numeric"
                                    aria-label={`EP Kasser for ${row.poNumber}`}
                                    disabled={saving}
                                    value={epCounts[row.purchaseOrderId] ?? ""}
                                    onChange={(event) =>
                                      updateEpCount(row.purchaseOrderId, event.target.value)
                                    }
                                    className="h-9 w-20 rounded-md border bg-background px-2 text-center text-sm"
                                  />
                                ) : null}
                              </td>

                              {/* Article */}
                              <td className="whitespace-nowrap px-3 py-2">{row.articleNumber}</td>

                              {/* Product */}
                              <td className="px-3 py-2">{row.productName}</td>

                              {/* Ordered */}
                              <td className="px-3 py-2 text-right">{row.quantityOrdered}</td>

                              {/* Received so far */}
                              <td className="px-3 py-2 text-right">{row.previouslyReceived}</td>

                              {/* Outstanding before this delivery */}
                              <td className="px-3 py-2 text-right">{row.quantityExpected}</td>

                              {/* Delivered: the actual total, entered directly. Empty = not entered. */}
                              <td className="px-3 py-2">
                                {/* Which PO line is being entered, right at the box. */}
                                {selectedLineId === lineId && (
                                  <p
                                    className="mb-1 whitespace-nowrap text-xs font-semibold text-primary"
                                    aria-live="polite"
                                  >
                                    Entering: {row.poNumber} / {row.articleNumber}
                                  </p>
                                )}

                                <input
                                  id={fieldId(lineId, "quantity")}
                                  onFocus={() => setSelectedLineId(lineId)}
                                  type="number"
                                  min="0"
                                  step="1"
                                  inputMode="numeric"
                                  aria-label={`Delivered quantity for ${row.poNumber} ${row.articleNumber}`}
                                  placeholder="—"
                                  disabled={saving}
                                  value={row.quantityReceived ?? ""}
                                  onChange={(event) =>
                                    updateEntry(lineId, {
                                      quantityReceived: parseQuantityInput(event.target.value),
                                    })
                                  }
                                  onKeyDown={(event) => handleLineEnter(event, row)}
                                  aria-invalid={Boolean(quantityProblem)}
                                  className={`h-9 w-24 rounded-md border bg-background px-2 text-right text-sm ${
                                    quantityProblem ? "border-destructive" : ""
                                  }`}
                                />

                                {quantityProblem && (
                                  <p className="mt-1 max-w-40 text-xs text-destructive">{quantityProblem}</p>
                                )}
                              </td>

                              {/* Difference: delivered minus outstanding */}
                              <td className={`px-3 py-2 text-right font-semibold ${differenceClass(row.difference)}`}>
                                {formatDifference(row.difference)}
                              </td>

                              {/* Reason Code */}
                              <td className="px-3 py-2">
                                <select
                                  id={fieldId(lineId, "reason")}
                                  value={row.reasonCode}
                                  disabled={saving}
                                  aria-label={`Reason code for ${row.poNumber} ${row.articleNumber}`}
                                  aria-invalid={Boolean(reasonProblem)}
                                  required={isDiscrepancy}
                                  onChange={(event) => updateEntry(lineId, { reasonCode: event.target.value })}
                                  onKeyDown={(event) => handleLineEnter(event, row)}
                                  className={`h-9 min-w-44 rounded-md border bg-background px-2 text-sm ${
                                    reasonProblem ? "border-destructive" : ""
                                  }`}
                                >
                                  <option value="">—</option>
                                  {extraReason && <option value={extraReason}>{extraReason}</option>}
                                  {reasonOptions.map((code) => (
                                    <option key={code} value={code}>
                                      {code}
                                    </option>
                                  ))}
                                </select>

                                {reasonProblem && (
                                  <p className="mt-1 max-w-44 text-xs text-destructive">{reasonProblem}</p>
                                )}
                              </td>

                              {/* Action */}
                              <td className="px-3 py-2">
                                <select
                                  id={fieldId(lineId, "action")}
                                  value={row.actionStatus}
                                  disabled={saving}
                                  aria-label={`Action for ${row.poNumber} ${row.articleNumber}`}
                                  aria-invalid={Boolean(actionProblem)}
                                  required={needsAction}
                                  onChange={(event) => updateEntry(lineId, { actionStatus: event.target.value })}
                                  onKeyDown={(event) => handleLineEnter(event, row)}
                                  className={`h-9 min-w-44 rounded-md border bg-background px-2 text-sm ${
                                    actionProblem ? "border-destructive" : ""
                                  }`}
                                >
                                  <option value="">—</option>
                                  {ACTION_CODES.map((code) => (
                                    <option key={code} value={code}>
                                      {code}
                                    </option>
                                  ))}
                                </select>

                                {actionProblem && (
                                  <p className="mt-1 max-w-44 text-xs text-destructive">{actionProblem}</p>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Totals of everything entered and not yet saved */}
                <div className="grid border-t md:grid-cols-4">
                  <div className="border-b p-4 md:border-b-0 md:border-r">
                    <p className="text-sm text-muted-foreground">Entered, not saved</p>
                    <p className="mt-1 text-2xl font-bold">
                      {enteredRows.length === 0
                        ? "—"
                        : `${enteredRows.length} line${enteredRows.length === 1 ? "" : "s"} · ${enteredPoCount} PO${enteredPoCount === 1 ? "" : "s"}`}
                    </p>
                  </div>

                  <div className="border-b p-4 md:border-b-0 md:border-r">
                    <p className="text-sm text-muted-foreground">Total Outstanding</p>
                    <p className="mt-1 text-2xl font-bold">{enteredRows.length ? totalExpected : "—"}</p>
                  </div>

                  <div className="border-b p-4 md:border-b-0 md:border-r">
                    <p className="text-sm text-muted-foreground">Total Delivered</p>
                    <p className="mt-1 text-2xl font-bold">{enteredRows.length ? totalDelivered : "—"}</p>
                  </div>

                  <div className="p-4">
                    <p className="text-sm text-muted-foreground">Total Difference</p>
                    <p
                      className={`mt-1 text-2xl font-bold ${
                        enteredRows.length ? differenceClass(totalDifference) : "text-muted-foreground"
                      }`}
                    >
                      {enteredRows.length ? formatDifference(totalDifference) : "—"}
                    </p>
                  </div>
                </div>
              </div>

              {/* Result of the last save attempt */}
              {saveMessage && (
                <div
                  role={saveMessage.kind === "error" ? "alert" : "status"}
                  className={`mt-4 rounded-md border p-4 text-sm ${
                    saveMessage.kind === "error"
                      ? "border-destructive text-destructive"
                      : "border-green-600 text-green-700"
                  }`}
                >
                  {saveMessage.lines.map((line) => (
                    <p key={line.text}>{line.text}</p>
                  ))}
                </div>
              )}

              {/* Saving is paused while the quantities on screen may be out of date */}
              {dataIsStale && (
                <div
                  role="alert"
                  className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive p-4 text-sm text-destructive"
                >
                  <p>
                    The latest quantities could not be loaded, so the numbers on screen may be out
                    of date. Saving is paused until they are reloaded.
                  </p>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleManualReload}
                    disabled={reloading}
                  >
                    {reloading ? "Reloading..." : "Reload data"}
                  </Button>
                </div>
              )}

              {/* POs whose last save was uncertain: sent again only after an explicit confirmation */}
              {uncertainPos.length > 0 && (
                <div
                  role="alert"
                  className="mt-4 space-y-4 rounded-md border border-destructive p-4 text-sm text-destructive"
                >
                  {uncertainPos.map(({ purchaseOrderId, poNumber }) => {
                    const stillOpen = lines.some((line) => line.purchaseOrderId === purchaseOrderId);

                    // Not receivable any more (for example fully received):
                    // nothing can be sent, so only explain and allow dismissing.
                    if (!stillOpen) {
                      return (
                        <div
                          key={purchaseOrderId}
                          className="flex flex-wrap items-center justify-between gap-3"
                        >
                          <p>{closedPurchaseOrderText(poNumber, closedStatuses[purchaseOrderId])}</p>

                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => clearUncertain(purchaseOrderId)}
                          >
                            Dismiss
                          </Button>
                        </div>
                      );
                    }

                    return (
                      <div key={purchaseOrderId} className="space-y-2">
                        <p>
                          {poNumber}: the last save may already have been recorded, even though no
                          confirmation was received. Check its "Received so far" column against the
                          delivery. If the delivery is already included there, choose "It was saved
                          – clear these entries". Only allow sending it again if it is not included;
                          otherwise it would be recorded twice.
                        </p>

                        {dataIsStale && (
                          <p>
                            Reload the data first: the "Received so far" numbers on screen may be
                            out of date.
                          </p>
                        )}

                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => clearSavedUncertain(purchaseOrderId, poNumber)}
                            disabled={saving || dataIsStale}
                          >
                            It was saved – clear these entries
                          </Button>

                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => clearUncertain(purchaseOrderId)}
                            disabled={saving || dataIsStale}
                          >
                            I checked "Received so far" – {poNumber} was not saved, allow sending
                            it again
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Save */}
              <div className="mt-4 flex justify-end">
                <Button
                  type="button"
                  onClick={handleSaveReceiving}
                  disabled={enteredRows.length === 0 || saving || dataIsStale}
                >
                  {saving
                    ? "Saving..."
                    : enteredRows.length > 0
                      ? `Save Receiving (${enteredRows.length} line${enteredRows.length === 1 ? "" : "s"})`
                      : "Save Receiving"}
                </Button>
              </div>
            </div>
          )}

          {/* Excel / Qlik Import */}
          {entryMode === "import" && (
            <div className="mt-8 rounded-lg border border-dashed p-12 text-center">
              <h2 className="text-lg font-semibold">Excel / Qlik Import</h2>

              <p className="mt-2 text-sm text-muted-foreground">
                Import functionality will be connected later.
              </p>

              <Button type="button" className="mt-4">
                Choose Excel File
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default ReceivingPage;
