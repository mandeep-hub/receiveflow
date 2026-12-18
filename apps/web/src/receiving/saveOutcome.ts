// Decisions after a save attempt on the Receiving page. Pure functions with
// no imports, so they can be tested with plain `node --test`.

// How a PO's save ended when it did not succeed:
//   "rejected":  the API answered and definitely did not save (4xx, such as
//                400 validation or 409 "not open for receiving");
//   "uncertain": no reliable answer, so it may have been saved.
export type SaveFailureKind = "rejected" | "uncertain";

// Reload the open lines after any save that changed or may have changed data
// (a success or an uncertain result), and after a definite rejection: a
// rejection often means the PO changed on the server (for example another
// delivery was received), so the outstanding quantities on screen are stale.
export function shouldReloadAfterSave(savedCount: number, failure: SaveFailureKind | null) {
  return savedCount > 0 || failure !== null;
}

// The note shown under "Not saved: <PO>. <API message>" after a rejected
// save, depending on what the reload found. Unsaved entries are kept by line,
// so they are still on screen when the PO is still open.
export function rejectedSaveNote(
  poNumber: string,
  reload: "open" | "closed" | "failed",
  status?: string | null,
) {
  if (reload === "failed") {
    return `The latest data for ${poNumber} could not be loaded. Its entries are kept; reload the data and review them before saving again.`;
  }

  if (reload === "closed") {
    return `${poNumber} is no longer open for receiving${
      status ? ` (status: ${status})` : ""
    }, so its entries can no longer be sent. Check the purchase order and the end-of-day report.`;
  }

  return `The purchase order data for ${poNumber} has been reloaded and may have changed. Its entries are kept: review the delivered quantities, differences, reasons and actions before saving again.`;
}
