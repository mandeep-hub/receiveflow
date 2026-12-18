// What the Receiving page does after a save attempt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rejectedSaveNote, shouldReloadAfterSave } from "../src/receiving/saveOutcome.ts";

test("open lines are reloaded after a rejected save (400/409), as after a success or an uncertain result", () => {
  assert.equal(shouldReloadAfterSave(0, "rejected"), true);
  assert.equal(shouldReloadAfterSave(0, "uncertain"), true);
  assert.equal(shouldReloadAfterSave(2, null), true);
  assert.equal(shouldReloadAfterSave(1, "rejected"), true);
  // Nothing was sent or nothing could have changed: no reload.
  assert.equal(shouldReloadAfterSave(0, null), false);
});

test("after a rejection the employee is told to review the kept entries", () => {
  const note = rejectedSaveNote("PO-100", "open");
  assert.match(note, /PO-100 has been reloaded and may have changed/);
  assert.match(note, /entries are kept/);
  assert.match(note, /quantities, differences, reasons and actions/);
});

test("a rejected PO that is no longer open is explained, with its status when known", () => {
  assert.equal(
    rejectedSaveNote("PO-100", "closed", "RECEIVED"),
    "PO-100 is no longer open for receiving (status: RECEIVED), so its entries can no longer be sent. Check the purchase order and the end-of-day report.",
  );
  assert.match(rejectedSaveNote("PO-100", "closed", null), /^PO-100 is no longer open for receiving, so/);
});

test("a failed reload after a rejection keeps the entries and asks for a reload", () => {
  assert.match(rejectedSaveNote("PO-100", "failed"), /could not be loaded\. Its entries are kept; reload the data/);
});
