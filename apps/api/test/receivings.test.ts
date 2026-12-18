// Database-backed tests for the receiving API (POST /receivings, the
// receiving lists, open lines and the end-of-day report). They run against
// receiveflow_test only:
//   - test/guard.ts (loaded by `yarn test`) has already checked the URL and
//     pointed DATABASE_URL at it;
//   - getTestDatabase() verifies the test client's database name;
//   - the app is imported only after that, and its own Prisma client is
//     verified separately, before any test record is created.
// Every record is tagged with this run's tag and cleaned up by exact id.
// Requests are made as a logged-in WAREHOUSE test user (session cookie and
// CSRF token), as the frontend does; only the Excel import needs an ADMIN.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { disconnectTestDatabase, getTestDatabase } from "./db.ts";
import {
  authHeaders,
  cleanupTrackedRecords,
  createProduct,
  createPurchaseOrder,
  createSupplier,
  createTestUser,
  createTracker,
  loginAs,
  randomTestPassword,
  trackReceiving,
  type PurchaseOrderStatus,
  type TestDatabase,
  type TestSession,
} from "./fixtures.ts";

const TEST_DATABASE_NAME = "receiveflow_test";

const tracker = createTracker();

let db: TestDatabase | undefined;
let appPrisma: { $disconnect(): Promise<void> } | undefined;
let server: Server | undefined;
let baseUrl = "";

type TestPo = { id: number; itemId: number; itemIds: number[] };

// A short delivery's fitting reason and action, used where the test is not
// about the codes themselves.
const SHORT = { reasonCode: "LESS PCS IN BOX", actionStatus: "DELIVERED LESS" } as const;
const OVER = { reasonCode: "EXTRA PCS", actionStatus: "WIN SUPPLIER" } as const;

const QUANTITY_ERROR = "Each item must have a quantityReceived that is a whole number of 0 or more";

// One purchase order per test (created in before()), so no test depends on another.
const pos: Record<string, TestPo> = {};

// Each invalid quantity gets its own purchase order.
const INVALID_QUANTITIES = [
  ["negative", -1],
  ["fractional", 1.5],
  ["text", "3"],
  ["missing", undefined],
] as const;

let warehouseUser: { id: number; email: string };
let warehouseSession: TestSession;
let adminSession: TestSession;
let supplierCode = "";
let articleNumber = "";
let scanArticleNumber = "";

// "session" (default): cookie and CSRF token; "no-csrf": cookie only;
// "none": neither.
async function postReceiving(body: unknown, auth: "session" | "no-csrf" | "none" = "session") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  if (auth === "session") {
    Object.assign(headers, authHeaders(warehouseSession));
  } else if (auth === "no-csrf") {
    headers.Cookie = warehouseSession.cookie;
  }

  const response = await fetch(`${baseUrl}/receivings`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const result = { status: response.status, body: await response.json().catch(() => null) };

  // Track before any assertion, so a failing test can't leave an untracked row.
  trackReceiving(tracker, result);

  return result;
}

async function getJson(path: string) {
  const response = await fetch(`${baseUrl}${path}`, { headers: authHeaders(warehouseSession) });

  return { status: response.status, body: await response.json().catch(() => null) };
}

// One line, one receiving: the shape most tests send.
function oneLine(po: TestPo, line: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { purchaseOrderId: po.id, epCount: 1, items: [{ purchaseOrderItemId: po.itemId, ...line }], ...extra };
}

async function expectSaved(body: unknown) {
  const response = await postReceiving(body);
  assert.equal(response.status, 201, JSON.stringify(response.body));

  return response.body;
}

// Checks a PO's saved state in the database: its number of receivings, the
// total quantity received on its first item, and its status. After a rejected
// request, the expected values are the ones from before it, which proves
// nothing was saved and nothing changed.
async function assertPurchaseOrderState(
  po: TestPo,
  expected: { status: PurchaseOrderStatus; receivings: number; totalReceived: number },
) {
  const receivings = await db!.receiving.count({ where: { purchaseOrderId: po.id } });
  assert.equal(receivings, expected.receivings, "number of receivings on the PO");

  const received = await db!.receivingItem.aggregate({
    where: { purchaseOrderItemId: po.itemId },
    _sum: { quantityReceived: true },
  });
  assert.equal(received._sum.quantityReceived ?? 0, expected.totalReceived, "total received");

  const purchaseOrder = await db!.purchaseOrder.findUnique({ where: { id: po.id } });
  assert.equal(purchaseOrder?.status, expected.status, "purchase order status");
}

// A refused request: the status, the exact error, and nothing saved or changed.
async function expectRefused(
  po: TestPo,
  body: unknown,
  status: number,
  error: string,
  state: { status: PurchaseOrderStatus; receivings: number; totalReceived: number } = {
    status: "OPEN",
    receivings: 0,
    totalReceived: 0,
  },
) {
  const response = await postReceiving(body);
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.deepEqual(response.body, { error });
  await assertPurchaseOrderState(po, state);
}

// Moves a saved receiving to a given moment, to test report day boundaries.
async function setReceivedAt(receivingId: number, iso: string) {
  await db!.receiving.update({ where: { id: receivingId }, data: { receivedAt: new Date(iso) } });
}

before(async () => {
  // 1. The test client: guard marker, URL and current_database() are checked here.
  db = await getTestDatabase();

  // 2. The app and its Prisma client, loaded only after step 1 passed.
  const { default: app } = await import("../src/app.js");
  const { default: prisma } = await import("../src/lib/prisma.js");
  appPrisma = prisma;

  const appDatabase = await prisma.$queryRaw<{ current_database: string }[]>`
    SELECT current_database()
  `;
  if (appDatabase[0]?.current_database !== TEST_DATABASE_NAME) {
    throw new Error(`[receivings test] The app is not connected to "${TEST_DATABASE_NAME}"; stopping`);
  }

  // 3. Start the app on a random local port (never 3000).
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server!.once("listening", resolve).once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 4. Tagged WAREHOUSE and ADMIN users, logged in through the API.
  const warehouse = await createTestUser(db, tracker, {
    label: "warehouse",
    role: "WAREHOUSE",
    password: randomTestPassword(),
  });
  warehouseUser = warehouse;
  warehouseSession = await loginAs(baseUrl, warehouse);
  const admin = await createTestUser(db, tracker, {
    label: "admin",
    role: "ADMIN",
    password: randomTestPassword(),
  });
  adminSession = await loginAs(baseUrl, admin);

  // 5. Test records, all tagged with this run's tag.
  const supplier = await createSupplier(db, tracker);
  const product = await createProduct(db, tracker);
  const scanProduct = await createProduct(db, tracker, "SCAN");
  supplierCode = supplier.code;
  articleNumber = product.articleNumber;
  scanArticleNumber = scanProduct.articleNumber;
  const shared = { supplierId: supplier.id, productId: product.id, quantityOrdered: 10 };

  const create = async (suffix: string, options: Partial<Parameters<typeof createPurchaseOrder>[2]> = {}) => {
    pos[suffix] = await createPurchaseOrder(db!, tracker, { ...shared, suffix, ...options });
  };

  for (const suffix of [
    "PARTIAL", "DUPLICATE", "FULL", "OLD-CODES", "SHORT-RULES", "ZERO", "ZERO-NO-REASON",
    "OVER", "OVER-RULES", "SECOND-OVER", "EXACT-REASON", "EP-COUNT", "RECEIVED-BY", "REASON", "AUTH",
    "REPORT-WINTER", "REPORT-SUMMER",
  ]) {
    await create(suffix);
  }
  await create("DRAFT", { status: "DRAFT" });
  await create("CANCELLED", { status: "CANCELLED" });
  for (const [label] of INVALID_QUANTITIES) {
    await create(`QUANTITY-${label.toUpperCase()}`);
  }

  // Two lines, expected on 2001-02-10: one will be entered as 0, one not at all.
  await create("REPORT-EXPECTED", {
    expectedDeliveryDate: new Date("2001-02-10T00:00:00.000Z"),
    extraItems: [{ productId: scanProduct.id, quantityOrdered: 7 }],
  });

  // Scan search: the scanned article is on this open PO and on a DRAFT one.
  await create("SCAN-OPEN", { productId: scanProduct.id, quantityOrdered: 8 });
  await create("SCAN-DRAFT", { productId: scanProduct.id, quantityOrdered: 8, status: "DRAFT" });
});

after(async () => {
  try {
    if (db) {
      const result = await cleanupTrackedRecords(db, tracker);
      console.log(`[receivings test] cleanup: ${JSON.stringify(result)}`);
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await appPrisma?.$disconnect();
    await disconnectTestDatabase();
  }
});

// ---------- Saving: existing behaviour ----------

test("a valid partial receipt is saved and the PO becomes PARTIALLY_RECEIVED", async () => {
  const po = pos.PARTIAL;
  const body = await expectSaved(oneLine(po, { quantityReceived: 4, ...SHORT }));

  assert.equal(body.purchaseOrderId, po.id);
  assert.equal(body.epCount, 1);
  assert.equal(body.items.length, 1);

  const [item] = body.items;
  assert.equal(item.purchaseOrderItemId, po.itemId);
  assert.equal(item.quantityReceived, 4);
  assert.equal(item.reasonCode, "LESS PCS IN BOX");
  assert.equal(item.actionStatus, "DELIVERED LESS");
  assert.equal(item.quantityExpected, 10);
  assert.equal(item.previouslyReceived, 0);
  assert.equal(item.totalReceived, 4);
  assert.equal(item.remainingQuantity, 6);
  assert.equal(item.difference, -6);
  assert.equal(item.totalDifference, -6);

  // The database agrees with the response.
  const saved = await db!.receiving.findUnique({
    where: { id: body.id },
    include: { items: true },
  });
  assert.ok(saved, "the receiving must be saved");
  assert.equal(saved.purchaseOrderId, po.id);
  assert.deepEqual(
    saved.items.map((i) => [i.purchaseOrderItemId, i.quantityReceived, i.quantityExpected]),
    [[po.itemId, 4, 10]],
  );

  const purchaseOrder = await db!.purchaseOrder.findUnique({ where: { id: po.id } });
  assert.equal(purchaseOrder?.status, "PARTIALLY_RECEIVED");
});

test("a nonexistent purchase order returns 404 and saves no receiving", async () => {
  // Pick an id above every existing purchase order, then confirm it is unused.
  const highest = await db!.purchaseOrder.aggregate({ _max: { id: true } });
  const missingId = (highest._max.id ?? 0) + 1_000_000;
  assert.equal(await db!.purchaseOrder.findUnique({ where: { id: missingId } }), null);

  const response = await postReceiving({
    purchaseOrderId: missingId,
    epCount: 1,
    items: [{ purchaseOrderItemId: 1, quantityReceived: 1 }],
  });

  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: "Purchase order not found" });
  assert.equal(await db!.receiving.count({ where: { purchaseOrderId: missingId } }), 0);
});

test("duplicate items in one request return 400 and save no receiving", async () => {
  const po = pos.DUPLICATE;

  await expectRefused(
    po,
    {
      purchaseOrderId: po.id,
      epCount: 1,
      items: [
        { purchaseOrderItemId: po.itemId, quantityReceived: 3, ...SHORT },
        { purchaseOrderItemId: po.itemId, quantityReceived: 3, ...SHORT },
      ],
    },
    400,
    `Duplicate purchaseOrderItemId ${po.itemId} in request`,
  );
});

test("a full receipt makes the PO RECEIVED, and a further receipt is refused", async () => {
  const po = pos.FULL;

  // Receiving everything that is outstanding needs no reason code.
  const body = await expectSaved(oneLine(po, { quantityReceived: 10 }));
  const [item] = body.items;
  assert.equal(item.quantityReceived, 10);
  assert.equal(item.reasonCode, null);
  assert.equal(item.actionStatus, null);
  assert.equal(item.totalReceived, 10);
  assert.equal(item.remainingQuantity, 0);
  assert.equal(item.difference, 0);
  assert.equal(item.totalDifference, 0);
  await assertPurchaseOrderState(po, { status: "RECEIVED", receivings: 1, totalReceived: 10 });

  // The PO is now closed for receiving, even for a valid over-delivery.
  await expectRefused(
    po,
    oneLine(po, { quantityReceived: 1, ...OVER }),
    409,
    "Purchase order is not open for receiving (status: RECEIVED)",
    { status: "RECEIVED", receivings: 1, totalReceived: 10 },
  );
});

for (const status of ["DRAFT", "CANCELLED"] as const) {
  test(`a ${status} PO is refused with 409 and nothing is saved`, async () => {
    const po = pos[status];

    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 5, ...SHORT }),
      409,
      `Purchase order is not open for receiving (status: ${status})`,
      { status, receivings: 0, totalReceived: 0 },
    );
  });
}

for (const [label, quantityReceived] of INVALID_QUANTITIES) {
  test(`an invalid quantity (${label}) is refused with 400 and nothing is saved`, async () => {
    const po = pos[`QUANTITY-${label.toUpperCase()}`];

    await expectRefused(po, oneLine(po, { quantityReceived, ...SHORT }), 400, QUANTITY_ERROR);
  });
}

test("a partial delivery without a reason code is refused with 400 and nothing is saved", async () => {
  const po = pos.REASON;

  for (const reasonCode of [undefined, null, ""]) {
    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 4, reasonCode, actionStatus: "DELIVERED LESS" }),
      400,
      "reasonCode is required for a partial delivery",
    );
  }
});

test("a receiving without a session is refused with 401 and nothing is saved", async () => {
  const po = pos.AUTH;
  const response = await postReceiving(oneLine(po, { quantityReceived: 10 }), "none");

  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { error: "Authentication required" });
  await assertPurchaseOrderState(po, { status: "OPEN", receivings: 0, totalReceived: 0 });
});

test("a receiving with a session but no CSRF token is refused with 403 and nothing is saved", async () => {
  const po = pos.AUTH;
  const response = await postReceiving(oneLine(po, { quantityReceived: 10 }), "no-csrf");

  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { error: "Invalid or missing CSRF token" });
  await assertPurchaseOrderState(po, { status: "OPEN", receivings: 0, totalReceived: 0 });
});

// ---------- Reason and action codes ----------

test("old reason and action codes are refused; only the Excel codes are accepted", async () => {
  const po = pos["OLD-CODES"];

  for (const reasonCode of ["PARTIAL_DELIVERY", "MISSING_ITEM", "OTHER", "missing item"]) {
    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 4, reasonCode, actionStatus: "DELIVERED LESS" }),
      400,
      "Invalid reasonCode",
    );
  }

  for (const actionStatus of ["FOLLOW_UP", "NO_ACTION", "delivered less"]) {
    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 4, reasonCode: "MISSING ITEM", actionStatus }),
      400,
      "Invalid actionStatus",
    );
  }
});

test("a short delivery needs a short-delivery reason and an action", async () => {
  const po = pos["SHORT-RULES"];

  await expectRefused(
    po,
    oneLine(po, { quantityReceived: 4, reasonCode: "LESS PCS IN BOX" }),
    400,
    "actionStatus is required for a discrepancy",
  );

  for (const reasonCode of ["EXTRA PCS", "MORE PCS IN BOX", "EXTRA PALLET", "EXTRA BOXES"]) {
    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 4, reasonCode, actionStatus: "DELIVERED LESS" }),
      400,
      `reasonCode ${reasonCode} does not fit a short delivery`,
    );
  }

  // BAD QUALITY fits a short delivery.
  const body = await expectSaved(
    oneLine(po, { quantityReceived: 4, reasonCode: "BAD QUALITY", actionStatus: "REJECTED" }),
  );
  assert.equal(body.items[0].reasonCode, "BAD QUALITY");
  assert.equal(body.items[0].actionStatus, "REJECTED");
});

test("an exact delivery with a reason needs an action", async () => {
  const po = pos["EXACT-REASON"];

  await expectRefused(
    po,
    oneLine(po, { quantityReceived: 10, reasonCode: "BAD QUALITY" }),
    400,
    "actionStatus is required when a reasonCode is given",
  );

  const body = await expectSaved(
    oneLine(po, { quantityReceived: 10, reasonCode: "BAD QUALITY", actionStatus: "WRITE-OFF SUPPLIER" }),
  );
  assert.equal(body.items[0].difference, 0);
  await assertPurchaseOrderState(po, { status: "RECEIVED", receivings: 1, totalReceived: 10 });
});

// ---------- Zero delivered ----------

test("zero delivered is saved as 0 with a reason and action, and the PO stays OPEN", async () => {
  const po = pos.ZERO;
  const body = await expectSaved(
    oneLine(po, { quantityReceived: 0, reasonCode: "MISSING ITEM", actionStatus: "NOT DELIVERED" }),
  );

  const [item] = body.items;
  assert.equal(item.quantityReceived, 0);
  assert.equal(item.quantityExpected, 10);
  assert.equal(item.difference, -10);
  assert.equal(item.totalReceived, 0);
  assert.equal(item.remainingQuantity, 10);

  // A real row with 0 exists: "entered as 0" is not "not entered".
  const saved = await db!.receivingItem.findMany({ where: { purchaseOrderItemId: po.itemId } });
  assert.deepEqual(saved.map((i) => i.quantityReceived), [0]);
  await assertPurchaseOrderState(po, { status: "OPEN", receivings: 1, totalReceived: 0 });
});

test("zero delivered without a reason or action is refused", async () => {
  const po = pos["ZERO-NO-REASON"];

  await expectRefused(po, oneLine(po, { quantityReceived: 0 }), 400, "reasonCode is required for a partial delivery");
  await expectRefused(
    po,
    oneLine(po, { quantityReceived: 0, reasonCode: "MISSING ITEM" }),
    400,
    "actionStatus is required for a discrepancy",
  );
});

// ---------- Over-delivery ----------

test("an over-delivery needs an over-delivery reason and an action", async () => {
  const po = pos["OVER-RULES"];

  await expectRefused(po, oneLine(po, { quantityReceived: 11 }), 400, "reasonCode is required for an over-delivery");
  await expectRefused(
    po,
    oneLine(po, { quantityReceived: 11, reasonCode: "EXTRA PCS" }),
    400,
    "actionStatus is required for a discrepancy",
  );

  for (const reasonCode of ["LESS PCS IN BOX", "MISSING ITEM"]) {
    await expectRefused(
      po,
      oneLine(po, { quantityReceived: 11, reasonCode, actionStatus: "WIN SUPPLIER" }),
      400,
      `reasonCode ${reasonCode} does not fit an over-delivery`,
    );
  }
});

test("an over-delivery with a fitting reason and action is saved and the PO becomes RECEIVED", async () => {
  const po = pos.OVER;
  const body = await expectSaved(oneLine(po, { quantityReceived: 11, reasonCode: "EXTRA PALLET", actionStatus: "CORRECTED" }));

  const [item] = body.items;
  assert.equal(item.quantityReceived, 11);
  assert.equal(item.quantityExpected, 10);
  assert.equal(item.difference, 1);
  assert.equal(item.totalReceived, 11);
  assert.equal(item.totalDifference, 1);
  assert.equal(item.remainingQuantity, 0);
  await assertPurchaseOrderState(po, { status: "RECEIVED", receivings: 1, totalReceived: 11 });
});

test("a second delivery is compared with what was outstanding, in every endpoint", async () => {
  const po = pos["SECOND-OVER"];

  await expectSaved(oneLine(po, { quantityReceived: 4, ...SHORT }));
  await assertPurchaseOrderState(po, { status: "PARTIALLY_RECEIVED", receivings: 1, totalReceived: 4 });

  // 6 were outstanding and 7 arrived: 1 over on this delivery and on the line.
  const second = await expectSaved(oneLine(po, { quantityReceived: 7, ...OVER }));
  const [item] = second.items;
  assert.equal(item.previouslyReceived, 4);
  assert.equal(item.quantityExpected, 6);
  assert.equal(item.difference, 1);
  assert.equal(item.totalReceived, 11);
  assert.equal(item.totalDifference, 1);
  await assertPurchaseOrderState(po, { status: "RECEIVED", receivings: 2, totalReceived: 11 });

  // GET /receivings/:id used to report 7 - 10 = -3 here.
  const single = await getJson(`/receivings/${second.id}`);
  assert.equal(single.status, 200);
  assert.equal(single.body.items[0].difference, 1);
  assert.equal(single.body.items[0].quantityExpected, 6);
  assert.equal(single.body.items[0].totalDifference, 1);

  const list = await getJson("/receivings");
  assert.equal(list.status, 200);
  const listed = list.body.find((r: { id: number }) => r.id === second.id);
  assert.equal(listed.items[0].difference, 1);
  assert.equal(listed.items[0].totalDifference, 1);
});

// ---------- EP Kasser and user ----------

test("EP Kasser: empty is stored as null, 0 as 0, and invalid values are refused", async () => {
  const po = pos["EP-COUNT"];
  const line = { quantityReceived: 1, ...SHORT };
  const cases: [unknown, number | null][] = [
    [undefined, null],
    [null, null],
    [0, 0],
    [3, 3],
  ];

  for (const [index, [epCount, stored]] of cases.entries()) {
    const body = await expectSaved({
      purchaseOrderId: po.id,
      ...(epCount === undefined ? {} : { epCount }),
      items: [{ purchaseOrderItemId: po.itemId, ...line }],
    });
    assert.equal(body.epCount, stored, `epCount ${JSON.stringify(epCount)}`);

    const saved = await db!.receiving.findUnique({ where: { id: body.id } });
    assert.equal(saved?.epCount, stored);
    // EP Kasser never changes quantities.
    assert.equal(body.items[0].quantityReceived, 1);
    assert.equal(body.items[0].quantityExpected, 10 - index);
  }

  for (const epCount of ["", "2", -1, 1.5]) {
    await expectRefused(
      po,
      { purchaseOrderId: po.id, epCount, items: [{ purchaseOrderItemId: po.itemId, ...line }] },
      400,
      "epCount must be empty (null) or a whole number of 0 or more",
      { status: "PARTIALLY_RECEIVED", receivings: 4, totalReceived: 4 },
    );
  }
});

test("the receiving user is always the logged-in user, whatever the body says", async () => {
  const po = pos["RECEIVED-BY"];
  const body = await expectSaved(oneLine(po, { quantityReceived: 10 }, { receivedById: warehouseUser.id + 999_999 }));

  assert.equal(body.receivedById, warehouseUser.id);
  const saved = await db!.receiving.findUnique({ where: { id: body.id } });
  assert.equal(saved?.receivedById, warehouseUser.id);

  // Only the id and email are returned with a receiving, never the password hash.
  const single = await getJson(`/receivings/${body.id}`);
  assert.deepEqual(single.body.receivedBy, { id: warehouseUser.id, email: warehouseUser.email });
});

// ---------- End-of-day report ----------

// Report rows of one receiving (the response is untyped JSON).
function rowsFor(report: { rows: any[] }, receivingId: number): any[] {
  return report.rows.filter((row) => row.receivingId === receivingId);
}

for (const [season, suffix, receivedAt, day, dayBefore] of [
  ["winter (CET)", "REPORT-WINTER", "2001-01-15T23:30:00.000Z", "2001-01-16", "2001-01-15"],
  ["summer (CEST)", "REPORT-SUMMER", "2001-07-15T22:30:00.000Z", "2001-07-16", "2001-07-15"],
] as const) {
  test(`the report day follows Copenhagen time in ${season}`, async () => {
    const po = pos[suffix];
    const body = await expectSaved(oneLine(po, { quantityReceived: 4, ...SHORT }, { epCount: 2 }));

    // 00:30 in Copenhagen, but still the previous day in UTC.
    await setReceivedAt(body.id, receivedAt);

    const report = await getJson(`/receivings/report?date=${day}`);
    assert.equal(report.status, 200);
    assert.equal(report.body.timeZone, "Europe/Copenhagen");
    const [row] = rowsFor(report.body, body.id);
    assert.ok(row, `the receiving must be on ${day}`);
    assert.equal(row.day, day);
    assert.equal(row.poNumber, `${tracker.tag}-${suffix}`);
    assert.equal(row.articleNumber, tracker.tag);
    assert.equal(row.receivedBy, warehouseUser.email);
    assert.equal(row.quantityOrdered, 10);
    assert.equal(row.quantityReceived, 4);
    assert.equal(row.quantityExpected, 10);
    assert.equal(row.remainingQuantity, 10);
    assert.equal(row.difference, -6);
    assert.equal(row.totalDifference, -6);
    assert.equal(row.reasonCode, "LESS PCS IN BOX");
    assert.equal(row.actionStatus, "DELIVERED LESS");
    assert.equal(row.epCount, 2);

    const before = await getJson(`/receivings/report?date=${dayBefore}`);
    assert.equal(before.status, 200);
    assert.equal(rowsFor(before.body, body.id).length, 0, `the receiving must not be on ${dayBefore}`);
  });
}

test("the report keeps a line entered as 0 apart from a line not entered", async () => {
  const po = pos["REPORT-EXPECTED"];
  const [zeroLineId, notEnteredLineId] = po.itemIds;

  const body = await expectSaved({
    purchaseOrderId: po.id,
    epCount: null,
    items: [
      { purchaseOrderItemId: zeroLineId, quantityReceived: 0, reasonCode: "MISSING ITEM", actionStatus: "NOT DELIVERED" },
    ],
  });
  await setReceivedAt(body.id, "2001-02-10T09:00:00.000Z");

  const report = await getJson("/receivings/report?date=2001-02-10");
  assert.equal(report.status, 200);

  // Entered as 0: a delivery row with quantity 0.
  const [row] = rowsFor(report.body, body.id);
  assert.equal(row.purchaseOrderItemId, zeroLineId);
  assert.equal(row.quantityReceived, 0);
  assert.equal(row.difference, -10);
  assert.equal(row.epCount, null);

  // Not entered: listed as expected but not received, and not as a row.
  const notReceived = report.body.notReceived.filter((line: { purchaseOrderId: number }) => line.purchaseOrderId === po.id);
  assert.deepEqual(
    notReceived.map((line: { purchaseOrderItemId: number; quantityExpected: number; previouslyReceived: number }) => [
      line.purchaseOrderItemId,
      line.quantityExpected,
      line.previouslyReceived,
    ]),
    [[notEnteredLineId, 7, 0]],
  );
  assert.equal(
    report.body.rows.some((r: { purchaseOrderItemId: number }) => r.purchaseOrderItemId === notEnteredLineId),
    false,
  );
  assert.ok(report.body.summary.totalNotReceived >= 1);
});

// Imports a one-line PO of 10 through the API, as the Excel import does.
async function importPo(suffix: string, expectedDeliveryDate: string): Promise<TestPo> {
  const poNumber = `${tracker.tag}-${suffix}`;
  const response = await fetch(`${baseUrl}/purchase-orders/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminSession) },
    body: JSON.stringify({
      rows: [
        {
          rowNumber: 2,
          poNumber,
          supplierCode,
          articleNumber,
          quantityOrdered: 10,
          orderDate: "2001-03-01",
          expectedDeliveryDate,
        },
      ],
    }),
  });

  const saved = await db!.purchaseOrder.findUnique({ where: { poNumber }, include: { items: true } });

  // Track before any assertion, so a failing test can't leave an untracked row.
  if (saved) {
    tracker.purchaseOrderIds.push(saved.id);
  }

  assert.equal(response.status, 201, await response.text());
  assert.ok(saved, "the imported PO must be saved");
  assert.equal(saved.source, "EXCEL");
  assert.equal(saved.items.length, 1);

  return { id: saved.id, itemId: saved.items[0].id, itemIds: [saved.items[0].id] };
}

// The PO's "Expected, Not Entered" lines on a day, as
// [line id, ordered, previously received, outstanding].
async function notEnteredLines(po: TestPo, day: string) {
  const report = await getJson(`/receivings/report?date=${day}`);
  assert.equal(report.status, 200);
  assert.equal(report.body.summary.totalNotReceived, report.body.notReceived.length);
  assert.equal(
    report.body.rows.some((row: { purchaseOrderId: number }) => row.purchaseOrderId === po.id),
    false,
    `the PO must have no delivery on ${day}`,
  );

  return report.body.notReceived
    .filter((line: { purchaseOrderId: number }) => line.purchaseOrderId === po.id)
    .map(
      (line: {
        purchaseOrderItemId: number;
        quantityOrdered: number;
        previouslyReceived: number;
        quantityExpected: number;
      }) => [line.purchaseOrderItemId, line.quantityOrdered, line.previouslyReceived, line.quantityExpected],
    );
}

test("an imported PO with nothing received is expected, not entered, with its full quantity", async () => {
  const po = await importPo("IMPORT-EXPECTED", "2001-03-14");
  await assertPurchaseOrderState(po, { status: "OPEN", receivings: 0, totalReceived: 0 });

  assert.deepEqual(await notEnteredLines(po, "2001-03-14"), [[po.itemId, 10, 0, 10]]);

  // Only on its expected date.
  assert.deepEqual(await notEnteredLines(po, "2001-03-13"), []);
  assert.deepEqual(await notEnteredLines(po, "2001-03-15"), []);
});

test("an imported PO partly received early is expected, not entered, with only the rest", async () => {
  const po = await importPo("IMPORT-EARLY-PARTIAL", "2001-03-14");
  const body = await expectSaved(oneLine(po, { quantityReceived: 4, ...SHORT }));
  await setReceivedAt(body.id, "2001-03-12T09:00:00.000Z");
  await assertPurchaseOrderState(po, { status: "PARTIALLY_RECEIVED", receivings: 1, totalReceived: 4 });

  assert.deepEqual(await notEnteredLines(po, "2001-03-14"), [[po.itemId, 10, 4, 6]]);
});

test("an imported PO fully received early is not listed as expected, not entered", async () => {
  const po = await importPo("IMPORT-EARLY-FULL", "2001-03-14");
  const body = await expectSaved(oneLine(po, { quantityReceived: 10 }));
  await setReceivedAt(body.id, "2001-03-12T09:00:00.000Z");
  await assertPurchaseOrderState(po, { status: "RECEIVED", receivings: 1, totalReceived: 10 });

  assert.deepEqual(await notEnteredLines(po, "2001-03-14"), []);

  // The delivery is reported on the day it arrived instead.
  const early = await getJson("/receivings/report?date=2001-03-12");
  assert.equal(early.status, 200);
  const [row] = rowsFor(early.body, body.id);
  assert.equal(row?.quantityReceived, 10);
});

test("the report refuses malformed and impossible dates", async () => {
  for (const date of ["", "2026-1-5", "2026-02-30", "2027-02-29", "yesterday"]) {
    const report = await getJson(`/receivings/report?date=${encodeURIComponent(date)}`);
    assert.equal(report.status, 400, date);
    assert.deepEqual(report.body, { error: "Valid date is required in YYYY-MM-DD format" });
  }
});

// ---------- Open lines (receiving screen and scanning) ----------

test("open lines: a scanned article number finds its lines on open POs only", async () => {
  const response = await getJson(`/receivings/open-lines?search=${encodeURIComponent(scanArticleNumber.toLowerCase())}`);
  assert.equal(response.status, 200);

  const ours = response.body.filter((line: { poNumber: string }) => line.poNumber.startsWith(`${tracker.tag}-`));
  const byPo = new Map(ours.map((line: { poNumber: string }) => [line.poNumber, line]));

  // The open PO with that article and the expected-delivery PO's second line;
  // never the DRAFT PO, and never lines of other articles.
  assert.ok(byPo.has(`${tracker.tag}-SCAN-OPEN`));
  assert.ok(!byPo.has(`${tracker.tag}-SCAN-DRAFT`));
  assert.ok(ours.every((line: { articleNumber: string }) => line.articleNumber === scanArticleNumber));

  const open = byPo.get(`${tracker.tag}-SCAN-OPEN`) as Record<string, unknown>;
  assert.equal(open.purchaseOrderItemId, pos["SCAN-OPEN"].itemId);
  assert.equal(open.quantityOrdered, 8);
  assert.equal(open.previouslyReceived, 0);
  assert.equal(open.quantityExpected, 8);
  assert.equal(open.purchaseOrderStatus, "OPEN");
});

test("open lines: a PO number search returns all its lines with received totals", async () => {
  // PARTIAL received 4 of 10 in the first test of this file (tests in a file
  // run in order).
  const response = await getJson(`/receivings/open-lines?search=${encodeURIComponent(`${tracker.tag}-PARTIAL`)}`);
  assert.equal(response.status, 200);

  const line = response.body.find((l: { purchaseOrderItemId: number }) => l.purchaseOrderItemId === pos.PARTIAL.itemId);
  assert.ok(line, "the partially received line must be listed");
  assert.equal(line.previouslyReceived, 4);
  assert.equal(line.quantityExpected, 6);
  assert.equal(line.totalDifference, -6);

  // Fully received POs are not listed.
  const full = await getJson(`/receivings/open-lines?search=${encodeURIComponent(`${tracker.tag}-FULL`)}`);
  assert.equal(
    full.body.some((l: { purchaseOrderId: number }) => l.purchaseOrderId === pos.FULL.id),
    false,
  );
});

test("open lines: an overly long search is refused", async () => {
  const response = await getJson(`/receivings/open-lines?search=${"x".repeat(101)}`);
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: "search must be text of at most 100 characters" });
});
