// Validation rules for one received PO line. Pure functions, no database.

// The exact reason and action codes from the FG_DAGENS LEVERING workbook.
// Receivings saved before these were adopted may still hold older values;
// those stored values are left unchanged and are only shown, never accepted
// on new receivings.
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
export type ActionCode = (typeof ACTION_CODES)[number];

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

// PostgreSQL INTEGER limit; larger values cannot be stored.
export const MAX_QUANTITY = 2_147_483_647;

export function isValidQuantity(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_QUANTITY;
}

// EP Kasser: null (left empty) or a whole number of 0 or more. A missing
// field counts as empty. Returns undefined when the value is invalid.
export function parseEpCount(value: unknown): number | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }

  return isValidQuantity(value) ? value : undefined;
}

// undefined, null and "" all mean "no code chosen".
function optionalCode<T extends string>(
  value: unknown,
  allowed: readonly T[],
): { ok: true; code: T | null } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, code: null };
  }

  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? { ok: true, code: value as T }
    : { ok: false };
}

export type ValidatedLine = {
  quantityReceived: number;
  reasonCode: ReasonCode | null;
  actionStatus: ActionCode | null;
};

// Checks one line against what is outstanding before this delivery.
//   - quantityReceived: a whole number of 0 or more (0 = nothing arrived).
//   - short (fewer than outstanding, including 0): a short-delivery reason
//     and an action are required.
//   - over (more than outstanding): an over-delivery reason and an action
//     are required.
//   - exact: reason and action are optional, but a reason needs an action.
export function validateReceivingLine(
  line: { quantityReceived: unknown; reasonCode: unknown; actionStatus: unknown },
  outstanding: number,
): { ok: true; value: ValidatedLine } | { ok: false; error: string } {
  if (!isValidQuantity(line.quantityReceived)) {
    return {
      ok: false,
      error: "Each item must have a quantityReceived that is a whole number of 0 or more",
    };
  }

  const reason = optionalCode(line.reasonCode, REASON_CODES);
  if (!reason.ok) {
    return { ok: false, error: "Invalid reasonCode" };
  }

  const action = optionalCode(line.actionStatus, ACTION_CODES);
  if (!action.ok) {
    return { ok: false, error: "Invalid actionStatus" };
  }

  const quantityReceived = line.quantityReceived;
  const reasonCode = reason.code;
  const actionStatus = action.code;
  const difference = quantityReceived - outstanding;

  if (difference < 0) {
    if (!reasonCode) {
      return { ok: false, error: "reasonCode is required for a partial delivery" };
    }

    if (!SHORT_DELIVERY_REASON_CODES.includes(reasonCode)) {
      return { ok: false, error: `reasonCode ${reasonCode} does not fit a short delivery` };
    }
  }

  if (difference > 0) {
    if (!reasonCode) {
      return { ok: false, error: "reasonCode is required for an over-delivery" };
    }

    if (!OVER_DELIVERY_REASON_CODES.includes(reasonCode)) {
      return { ok: false, error: `reasonCode ${reasonCode} does not fit an over-delivery` };
    }
  }

  if (difference !== 0 && !actionStatus) {
    return { ok: false, error: "actionStatus is required for a discrepancy" };
  }

  if (difference === 0 && reasonCode && !actionStatus) {
    return { ok: false, error: "actionStatus is required when a reasonCode is given" };
  }

  return { ok: true, value: { quantityReceived, reasonCode, actionStatus } };
}
