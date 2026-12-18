// Receiving rules for the Receiving page. Pure functions with no imports, so
// they can be tested with plain `node --test`.
//
// These mirror the API rules in apps/api/src/receiving/rules.ts and
// quantities.ts (the two apps share no code). The API always re-checks
// everything; checking here only gives the employee immediate feedback.
// Both sides have tests that pin the exact code lists.
//
// The employee enters the actual delivered quantity directly. There is no
// box multiplication, units per box or conversion anywhere.

// The exact reason and action codes from the FG_DAGENS LEVERING workbook.
export const REASON_CODES = [
  "BAD QUALITY",
  "EXTRA PCS",
  "LESS PCS IN BOX",
  "MISSING ITEM",
  "MORE PCS IN BOX",
  "EXTRA PALLET",
  "EXTRA BOXES",
] as const;

export const ACTION_CODES = [
  "CORRECTED",
  "NEW ORDER",
  "REJECTED",
  "NOT DELIVERED",
  "WIN SUPPLIER",
  "WIN WASTE",
  "WRITE-OFF SUPPLIER",
  "WRITE-OFF WASTE",
  "DELIVERED LESS",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

// Reason codes that fit each direction of discrepancy. BAD QUALITY fits both.
export const SHORT_DELIVERY_REASON_CODES: readonly ReasonCode[] = [
  "LESS PCS IN BOX",
  "MISSING ITEM",
  "BAD QUALITY",
];

export const OVER_DELIVERY_REASON_CODES: readonly ReasonCode[] = [
  "EXTRA PCS",
  "MORE PCS IN BOX",
  "EXTRA PALLET",
  "EXTRA BOXES",
  "BAD QUALITY",
];

// PostgreSQL INTEGER limit, as in the API.
export const MAX_QUANTITY = 2_147_483_647;

// What was still expected on a PO line before this delivery.
export function outstandingQuantity(quantityOrdered: number, previouslyReceived: number) {
  return Math.max(quantityOrdered - previouslyReceived, 0);
}

// Delivered minus outstanding, or null while nothing is entered. An entered
// 0 gives a real difference (a full shortage).
export function lineDifference(quantityReceived: number | null, quantityExpected: number) {
  return quantityReceived === null ? null : quantityReceived - quantityExpected;
}

// The reason codes to offer: only those that fit a short or an over
// delivery; all of them when the quantity matches or is not entered yet.
export function reasonOptionsFor(difference: number | null): readonly ReasonCode[] {
  if (difference !== null && difference < 0) {
    return SHORT_DELIVERY_REASON_CODES;
  }

  if (difference !== null && difference > 0) {
    return OVER_DELIVERY_REASON_CODES;
  }

  return REASON_CODES;
}

export type LineEntry = {
  quantityReceived: number | null;
  // "" means "not chosen".
  reasonCode: string;
  actionStatus: string;
};

// Which field the problem is in, so the page can show the message there and
// move the cursor to it.
export type LineProblem = { field: "quantity" | "reason" | "action"; message: string };

// The same rules as the API's validateReceivingLine:
//   - a whole number of 0 or more;
//   - short (including 0): a short-delivery reason and an action;
//   - over: an over-delivery reason and an action;
//   - exact: both optional, but a reason needs an action.
// Returns null when the line is valid or nothing is entered yet.
export function validateLine(entry: LineEntry, quantityExpected: number): LineProblem | null {
  const quantity = entry.quantityReceived;

  if (quantity === null) {
    return null;
  }

  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY) {
    return { field: "quantity", message: "Enter a whole number of 0 or more." };
  }

  const reason = entry.reasonCode;
  const action = entry.actionStatus;

  if (reason && !(REASON_CODES as readonly string[]).includes(reason)) {
    return { field: "reason", message: "Choose a reason from the list." };
  }

  if (action && !(ACTION_CODES as readonly string[]).includes(action)) {
    return { field: "action", message: "Choose an action from the list." };
  }

  const difference = quantity - quantityExpected;

  if (difference < 0) {
    if (!reason) {
      return { field: "reason", message: "Choose a reason for the short delivery." };
    }

    if (!(SHORT_DELIVERY_REASON_CODES as readonly string[]).includes(reason)) {
      return { field: "reason", message: `${reason} does not fit a short delivery.` };
    }
  }

  if (difference > 0) {
    if (!reason) {
      return { field: "reason", message: "Choose a reason for the over-delivery." };
    }

    if (!(OVER_DELIVERY_REASON_CODES as readonly string[]).includes(reason)) {
      return { field: "reason", message: `${reason} does not fit an over-delivery.` };
    }
  }

  if (difference !== 0 && !action) {
    return { field: "action", message: "Choose an action for this discrepancy." };
  }

  if (difference === 0 && reason && !action) {
    return { field: "action", message: "Choose an action for the reason given." };
  }

  return null;
}

// The Delivered box: empty means "not entered" (null), never 0.
export function parseQuantityInput(value: string): number | null {
  return value.trim() === "" ? null : Number(value);
}

// EP Kasser: empty stays null, never 0.
export function parseEpCountInput(value: string): number | null {
  return value.trim() === "" ? null : Number(value);
}

export function isValidEpCount(value: number | null | undefined) {
  return value === null || value === undefined || (Number.isInteger(value) && value >= 0 && value <= MAX_QUANTITY);
}

// The same matching as GET /receivings/open-lines?search=: a line matches
// when its PO number or its article number contains the text, ignoring case.
export function matchesSearch(line: { poNumber: string; articleNumber: string }, search: string) {
  const needle = search.trim().toLowerCase();

  return (
    !needle ||
    line.poNumber.toLowerCase().includes(needle) ||
    line.articleNumber.toLowerCase().includes(needle)
  );
}
