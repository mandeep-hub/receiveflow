import { apiFetch } from "@/api/client";

export type CreateReceivingItem = {
  purchaseOrderItemId: number;
  quantityReceived: number;
  reasonCode?: string | null;
  actionStatus?: string | null;
};

export type CreateReceivingRequest = {
  purchaseOrderId: number;
  // EP Kasser. null when the employee left it empty (never sent as 0).
  epCount: number | null;
  items: CreateReceivingItem[];
};

// One line of GET /receivings/open-lines: an open PO line with what has been
// delivered so far added up on the server.
export type OpenLine = {
  purchaseOrderItemId: number;
  purchaseOrderId: number;
  poNumber: string;
  purchaseOrderStatus: string;
  expectedDeliveryDate: string | null;
  supplierName: string;
  articleNumber: string;
  productName: string;
  quantityOrdered: number;
  previouslyReceived: number;
  // Outstanding before the next delivery: max(ordered - received so far, 0).
  quantityExpected: number;
  // Received so far minus ordered.
  totalDifference: number;
};

// Open lines of all receivable POs, or only those whose PO number or article
// number contains `search` (case-insensitive; at most 100 characters).
export async function getOpenLines(search = ""): Promise<OpenLine[]> {
  const query = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : "";
  const response = await apiFetch(`/receivings/open-lines${query}`);

  if (!response.ok) {
    const errorData = await response.json().catch(() => null);
    throw new Error(errorData?.error || "Failed to fetch open purchase order lines");
  }

  return response.json();
}

// Exact error text of the API's 503 for POST /receivings when its
// transaction could not run and was rolled back. Must match the backend.
const API_BUSY_ERROR = "Receiving is busy, please try again";

// Why a save failed:
//   "rejected": the API answered and definitely did not save (4xx, or our
//               API's own "busy" 503, sent after its transaction rolled back);
//   "unknown":  no reliable answer (network failure, an unreadable reply, or
//               another server error), so the receiving MAY have been saved.
export class ReceivingRequestError extends Error {
  readonly outcome: "rejected" | "unknown";
  readonly status?: number;

  constructor(outcome: "rejected" | "unknown", message: string, status?: number) {
    super(message);
    this.name = "ReceivingRequestError";
    this.outcome = outcome;
    this.status = status;
  }
}

export async function createReceiving(data: CreateReceivingRequest) {
  let response: Response;

  try {
    // apiFetch adds the session cookie and the CSRF token.
    response = await apiFetch("/receivings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
  } catch {
    throw new ReceivingRequestError("unknown", "No response was received from the server.");
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => null);
    const message = errorData?.error || "Failed to save receiving";
    // A 503 is only a definite rejection when it is our API's own busy reply
    // (apps/api/src/app.ts). Any other 503, for example from a proxy that gave
    // up waiting, may come after the receiving was saved.
    const isApiBusyReply =
      response.status === 503 && errorData?.error === API_BUSY_ERROR;
    const definitelyNotSaved = response.status < 500 || isApiBusyReply;

    throw new ReceivingRequestError(
      definitelyNotSaved ? "rejected" : "unknown",
      message,
      response.status,
    );
  }

  try {
    return await response.json();
  } catch {
    throw new ReceivingRequestError(
      "unknown",
      "The server's reply could not be read.",
      response.status,
    );
  }
}
