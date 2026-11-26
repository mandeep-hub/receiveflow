// Quantity maths for receiving. Pure functions, no database.
//
// The employee enters the actual delivered quantity directly. There are no
// boxes, units per box or conversions anywhere in this file.
//
// Terms (for one purchase order line):
//   ordered            quantityOrdered on the PO line
//   previouslyReceived sum of all earlier deliveries on the line
//   outstanding        what was still expected before this delivery:
//                      max(ordered - previouslyReceived, 0)
//   difference         this delivery's discrepancy: delivered - outstanding
//                      (on a first delivery this is delivered - ordered)
//   totalReceived      previouslyReceived + delivered
//   totalDifference    running line discrepancy: totalReceived - ordered
//   remainingQuantity  what is still expected after it: max(ordered - totalReceived, 0)

export function outstandingQuantity(quantityOrdered: number, previouslyReceived: number) {
  return Math.max(quantityOrdered - previouslyReceived, 0);
}

export type DeliveryFigures = {
  quantityExpected: number;
  difference: number;
  previouslyReceived: number;
  totalReceived: number;
  totalDifference: number;
  remainingQuantity: number;
};

// `quantityExpected` is the outstanding quantity frozen when the delivery was
// saved. When it is missing (deliveries saved before it was stored), it is
// recalculated from the earlier deliveries.
export function deliveryFigures(input: {
  quantityOrdered: number;
  previouslyReceived: number;
  quantityReceived: number;
  quantityExpected?: number | null;
}): DeliveryFigures {
  const { quantityOrdered, previouslyReceived, quantityReceived } = input;
  const quantityExpected =
    input.quantityExpected ?? outstandingQuantity(quantityOrdered, previouslyReceived);
  const totalReceived = previouslyReceived + quantityReceived;

  return {
    quantityExpected,
    difference: quantityReceived - quantityExpected,
    previouslyReceived,
    totalReceived,
    totalDifference: totalReceived - quantityOrdered,
    remainingQuantity: Math.max(quantityOrdered - totalReceived, 0),
  };
}

export type HistoryItem = {
  id: number;
  receivingId: number;
  purchaseOrderItemId: number;
  quantityReceived: number;
  quantityExpected: number | null;
};

// Figures for every delivery in `items`, keyed by ReceivingItem id. `items`
// must contain the complete history of each PO line it mentions. Deliveries
// are replayed in the order they were saved: receiving ids come from a
// sequence used while the PO row is locked, so they follow that order
// exactly (receivedAt, a transaction start time, may not).
export function deliveryFiguresByItem(
  items: HistoryItem[],
  quantityOrderedByLine: Map<number, number>,
) {
  const sorted = [...items].sort((a, b) => a.receivingId - b.receivingId || a.id - b.id);
  const receivedSoFar = new Map<number, number>();
  const figures = new Map<number, DeliveryFigures>();

  for (const item of sorted) {
    const quantityOrdered = quantityOrderedByLine.get(item.purchaseOrderItemId);

    if (quantityOrdered === undefined) {
      throw new Error(`Missing quantityOrdered for purchase order item ${item.purchaseOrderItemId}`);
    }

    const previouslyReceived = receivedSoFar.get(item.purchaseOrderItemId) ?? 0;

    figures.set(
      item.id,
      deliveryFigures({
        quantityOrdered,
        previouslyReceived,
        quantityReceived: item.quantityReceived,
        quantityExpected: item.quantityExpected,
      }),
    );
    receivedSoFar.set(item.purchaseOrderItemId, previouslyReceived + item.quantityReceived);
  }

  return figures;
}
