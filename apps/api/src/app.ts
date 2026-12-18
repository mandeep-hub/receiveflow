import express from "express";
import cors from "cors";
import prisma from "./lib/prisma.js";
import type { Prisma } from "./generated/prisma/client.js";
import type { PurchaseOrderStatus } from "./generated/prisma/enums.js";
import { createAuth } from "./auth/index.js";
import { loadAuthConfig } from "./auth/config.js";
import { prismaAuthStore } from "./auth/store.js";
import { createMailer, deliversEmail, loadMailConfig } from "./mail/index.js";
import {
  createWarehouseUser,
  deactivateUser,
  listUsers,
  reactivateUser,
  resetUserPassword,
  UserAdminError,
} from "./auth/userAdmin.js";
import {
  deliveryFigures,
  deliveryFiguresByItem,
  outstandingQuantity,
} from "./receiving/quantities.js";

import { parseEpCount, validateReceivingLine } from "./receiving/rules.js";

import {
  WAREHOUSE_TIME_ZONE,
  warehouseDate,
  warehouseDayRange,
} from "./receiving/warehouseDay.js";

import {
  ImportConflictError,
  importPurchaseOrders,
  ImportRejectedError,
  validatePurchaseOrderImport,
} from "./purchaseOrders/excelImport.js";

import { ImportRequestError } from "./purchaseOrders/importRows.js";

const authConfig = loadAuthConfig();
const mailConfig = loadMailConfig();
// Exported so database-backed tests (MAIL_TRANSPORT=memory) can read the
// messages that were "sent".
export const mailer = createMailer(mailConfig);
const auth = createAuth({
  store: prismaAuthStore,
  config: authConfig,
  mailer,
  // With MAIL_TRANSPORT=disabled no reset link could arrive, so the
  // Forgot Password page tells users to contact an administrator instead.
  passwordResetByEmail: deliversEmail(mailConfig),
});
// Resolves when every password-reset email started so far has been handled.
export const waitForPendingAuthWork = auth.waitForPendingWork;
const requireAdmin = auth.requireRole("ADMIN");

const app = express();

app.disable("x-powered-by");

if (authConfig.trustProxyHops > 0) {
  app.set("trust proxy", authConfig.trustProxyHops);
}

app.use(cors(auth.corsOptions));
// A full 500-row import is larger than the default 100 KB body limit. Must come
// before the general parser, which then leaves the parsed body alone. A body it
// can't read gets a fixed JSON reply, never the parser's message or a stack trace.
const sendImportBodyError: express.ErrorRequestHandler = (
  error,
  _req,
  res,
  _next,
) => {
  if (error?.type === "entity.too.large") {
    return res
      .status(413)
      .json({ error: "The request is too large to import" });
  }

  return res
    .status(400)
    .json({ error: "The request could not be read as JSON" });
};

app.use(
  "/purchase-orders/import",
  express.json({ limit: "256kb" }),
  sendImportBodyError,
);
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    name: "ReceiveFlow API",
    status: "running",
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
  });
});

// Everything above is public. /auth/login and /auth/password-reset/* are
// public too; every route after this point needs a valid session (401 otherwise), and every state-changing
// request also needs the session's CSRF token from the frontend origin (403).
app.use(auth.router);
app.use(auth.requireAuth);
app.use(auth.requireCsrf);

app.get("/suppliers", async (req, res) => {
  const suppliers = await prisma.supplier.findMany();

  res.json(suppliers);
});

app.post("/suppliers", requireAdmin, async (req, res) => {
  try {
    const { code, name } = req.body;

    if (
      typeof code !== "string" ||
      typeof name !== "string" ||
      code.trim() === "" ||
      name.trim() === ""
    ) {
      return res.status(400).json({
        error: "Code and name are required",
      });
    }

    const supplier = await prisma.supplier.create({
      data: {
        code: code.trim(),
        name: name.trim(),
      },
    });

    res.status(201).json(supplier);
  } catch (error: any) {
    console.error(error);

    if (error.code === "P2002") {
      return res.status(409).json({
        error: "Supplier code already exists",
      });
    }

    res.status(500).json({
      error: "Failed to create supplier",
    });
  }
});
app.get("/suppliers/:id", async (req, res) => {
  const supplier = await prisma.supplier.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!supplier) {
    return res.status(404).json({ error: "Supplier not found" });
  }
  res.json(supplier);
});

app.put("/suppliers/:id", requireAdmin, async (req, res) => {
  const supplier = await prisma.supplier.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!supplier) {
    return res.status(404).json({
      error: "Supplier not found",
    });
  }

  const updatedSupplier = await prisma.supplier.update({
    where: {
      id: Number(req.params.id),
    },
    data: {
      name: req.body.name,
      active: req.body.active,
    },
  });

  res.json(updatedSupplier);
});
app.delete("/suppliers/:id", requireAdmin, async (req, res) => {
  const supplier = await prisma.supplier.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!supplier) {
    return res.status(404).json({
      error: "Supplier not found",
    });
  }

  await prisma.supplier.delete({
    where: {
      id: Number(req.params.id),
    },
  });

  res.status(200).json({
    message: `Supplier ${supplier.code} has been deleted`,
  });
});

app.get("/products", async (req, res) => {
  const products = await prisma.product.findMany();

  res.json(products);
});

app.get("/products/:id", async (req, res) => {
  const product = await prisma.product.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!product) {
    return res.status(404).json({
      error: "Product not found",
    });
  }

  res.json(product);
});

app.post("/products", requireAdmin, async (req, res) => {
  try {
    const { articleNumber, name } = req.body;

    if (
      typeof articleNumber !== "string" ||
      typeof name !== "string" ||
      articleNumber.trim() === "" ||
      name.trim() === ""
    ) {
      return res.status(400).json({
        error: "Article number and name are required",
      });
    }

    const product = await prisma.product.create({
      data: {
        articleNumber: articleNumber.trim(),
        name: name.trim(),
      },
    });

    res.status(201).json(product);
  } catch (error: any) {
    console.error(error);

    if (error.code === "P2002") {
      return res.status(409).json({
        error: "Article number already exists",
      });
    }

    res.status(500).json({
      error: "Failed to create product",
    });
  }
});

app.put("/products/:id", requireAdmin, async (req, res) => {
  const product = await prisma.product.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!product) {
    return res.status(404).json({
      error: "Product not found",
    });
  }

  const updatedProduct = await prisma.product.update({
    where: {
      id: Number(req.params.id),
    },
    data: {
      name: req.body.name,
      active: req.body.active,
    },
  });

  res.json(updatedProduct);
});

app.delete("/products/:id", requireAdmin, async (req, res) => {
  const product = await prisma.product.findUnique({
    where: {
      id: Number(req.params.id),
    },
  });

  if (!product) {
    return res.status(404).json({
      error: "Product not found",
    });
  }

  const updatedProduct = await prisma.product.update({
    where: {
      id: Number(req.params.id),
    },
    data: {
      active: false,
    },
  });

  res.json(updatedProduct);
});

//Purchase order endpoint

app.post("/purchase-orders", requireAdmin, async (req, res) => {
  try {
    const { poNumber, supplierId, orderDate, expectedDeliveryDate, items } =
      req.body;

    // Basic PO validation
    if (typeof poNumber !== "string" || poNumber.trim() === "") {
      return res.status(400).json({
        error: "PO number is required",
      });
    }

    if (!Number.isInteger(supplierId) || supplierId <= 0) {
      return res.status(400).json({
        error: "Valid supplierId is required",
      });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        error: "At least one purchase order item is required",
      });
    }

    // Validate dates
    const parsedOrderDate = new Date(orderDate);

    if (
      typeof orderDate !== "string" ||
      Number.isNaN(parsedOrderDate.getTime())
    ) {
      return res.status(400).json({
        error: "Valid orderDate is required",
      });
    }

    let parsedExpectedDeliveryDate: Date | undefined;

    if (expectedDeliveryDate !== undefined && expectedDeliveryDate !== null) {
      parsedExpectedDeliveryDate = new Date(expectedDeliveryDate);

      if (Number.isNaN(parsedExpectedDeliveryDate.getTime())) {
        return res.status(400).json({
          error: "Invalid expectedDeliveryDate",
        });
      }
    }

    // Validate supplier exists
    const supplier = await prisma.supplier.findUnique({
      where: {
        id: supplierId,
      },
    });

    if (!supplier) {
      return res.status(404).json({
        error: "Supplier not found",
      });
    }
    if (!supplier.active) {
      return res.status(400).json({
        error: "Supplier is inactive",
      });
    }

    // Validate each PO item
    for (const item of items) {
      if (!Number.isInteger(item.productId) || item.productId <= 0) {
        return res.status(400).json({
          error: "Each item must have a valid productId",
        });
      }

      if (
        !Number.isInteger(item.quantityOrdered) ||
        item.quantityOrdered <= 0
      ) {
        return res.status(400).json({
          error: "Each item must have a quantityOrdered greater than 0",
        });
      }
    }

    // Make sure all products exist
    const productIds = items.map((item: any) => item.productId);

    const products = await prisma.product.findMany({
      where: {
        id: {
          in: productIds,
        },
      },
    });

    if (products.length !== new Set(productIds).size) {
      return res.status(404).json({
        error: "One or more products were not found",
      });
    }
    // Make sure all products are active
    const inactiveProduct = products.find((product) => !product.active);

    if (inactiveProduct) {
      return res.status(400).json({
        error: `Product ${inactiveProduct.articleNumber} is inactive`,
      });
    }

    // Create the PO and its items
    const purchaseOrder = await prisma.purchaseOrder.create({
      data: {
        poNumber: poNumber.trim(),
        supplierId,
        orderDate: parsedOrderDate,
        expectedDeliveryDate: parsedExpectedDeliveryDate,
        items: {
          create: items.map((item: any) => ({
            productId: item.productId,
            quantityOrdered: item.quantityOrdered,
          })),
        },
      },
      include: {
        supplier: true,
        items: {
          include: {
            product: true,
          },
        },
      },
    });

    return res.status(201).json(purchaseOrder);
  } catch (error: any) {
    console.error(error);

    if (error.code === "P2002") {
      return res.status(409).json({
        error: "PO number already exists",
      });
    }

    return res.status(500).json({
      error: "Failed to create purchase order",
    });
  }
});

//Get purchase order

//Excel purchase order import (ADMIN only)

// Logs only an error code: a database error's message can quote the query.
function sendImportError(
  res: express.Response,
  error: unknown,
  message: string,
) {
  if (error instanceof ImportRequestError) {
    return res.status(400).json({ error: error.message });
  }

  if (error instanceof ImportRejectedError) {
    return res.status(422).json({ error: error.message, errors: error.errors });
  }

  if (error instanceof ImportConflictError) {
    return res.status(409).json({ error: error.message });
  }

  console.error(
    `[purchase order import] ${message} (code ${(error as { code?: unknown } | null)?.code ?? "unknown"})`,
  );

  return res.status(500).json({ error: message });
}

app.post("/purchase-orders/import/validate", requireAdmin, async (req, res) => {
  try {
    res.json(await validatePurchaseOrderImport(prisma, req.body));
  } catch (error) {
    sendImportError(res, error, "Failed to validate purchase orders");
  }
});

app.post("/purchase-orders/import", requireAdmin, async (req, res) => {
  try {
    res.status(201).json(await importPurchaseOrders(prisma, req.body));
  } catch (error) {
    sendImportError(res, error, "Failed to import purchase orders");
  }
});

app.get("/purchase-orders", async (req, res) => {
  try {
    const purchaseOrders = await prisma.purchaseOrder.findMany({
      include: {
        supplier: true,
        items: {
          include: {
            product: true,
          },
        },
      },
      orderBy: {
        orderDate: "desc",
      },
    });

    res.json(purchaseOrders);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Failed to fetch purchase orders",
    });
  }
});

//Get PO by id

app.get("/purchase-orders/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        error: "Invalid purchase order id",
      });
    }

    const purchaseOrder = await prisma.purchaseOrder.findUnique({
      where: {
        id,
      },
      include: {
        supplier: true,
        items: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!purchaseOrder) {
      return res.status(404).json({
        error: "Purchase order not found",
      });
    }

    res.json(purchaseOrder);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Failed to fetch purchase order",
    });
  }
});

//Receiving endpoint
// Reason and action codes, quantity maths and line validation live in
// src/receiving/ (rules.ts, quantities.ts) so every endpoint uses the same
// rules.

const RECEIVABLE_PURCHASE_ORDER_STATUSES: PurchaseOrderStatus[] = [
  "OPEN",
  "PARTIALLY_RECEIVED",
];

// Set deliberately; received quantities must not override them.
const FIXED_PURCHASE_ORDER_STATUSES: PurchaseOrderStatus[] = [
  "DRAFT",
  "CANCELLED",
];

// Only these user fields are ever returned with a receiving (never the
// password hash).
const RECEIVED_BY_SELECT = { select: { id: true, email: true } } as const;

// Delivery figures (quantityExpected, difference, totals) for every delivery
// ever made on the given PO lines, keyed by ReceivingItem id. Loads each
// line's complete history, so the figures are right whichever deliveries the
// caller is showing.
async function loadDeliveryFigures(
  db: Prisma.TransactionClient | typeof prisma,
  purchaseOrderItemIds: number[],
) {
  if (purchaseOrderItemIds.length === 0) {
    return new Map<number, ReturnType<typeof deliveryFigures>>();
  }

  const history = await db.receivingItem.findMany({
    where: { purchaseOrderItemId: { in: purchaseOrderItemIds } },
    select: {
      id: true,
      receivingId: true,
      purchaseOrderItemId: true,
      quantityReceived: true,
      quantityExpected: true,
      purchaseOrderItem: { select: { quantityOrdered: true } },
    },
  });

  const quantityOrderedByLine = new Map(
    history.map((item) => [
      item.purchaseOrderItemId,
      item.purchaseOrderItem.quantityOrdered,
    ]),
  );

  return deliveryFiguresByItem(history, quantityOrderedByLine);
}

// Total delivered so far per PO line.
async function loadReceivedTotals(purchaseOrderItemIds: number[]) {
  const totals = new Map<number, number>();

  if (purchaseOrderItemIds.length === 0) {
    return totals;
  }

  const items = await prisma.receivingItem.findMany({
    where: { purchaseOrderItemId: { in: purchaseOrderItemIds } },
    select: { purchaseOrderItemId: true, quantityReceived: true },
  });

  for (const item of items) {
    totals.set(
      item.purchaseOrderItemId,
      (totals.get(item.purchaseOrderItemId) ?? 0) + item.quantityReceived,
    );
  }

  return totals;
}

// Thrown inside a transaction to roll it back and return an HTTP error.
class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Locks the PO row until the transaction ends, so receivings and status
// recalculations for the same PO run one at a time. Returns false if the
// PO does not exist.
async function lockPurchaseOrder(
  db: Prisma.TransactionClient,
  purchaseOrderId: number,
) {
  const lockedRows = await db.$queryRaw<{ id: number }[]>`
    SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} FOR UPDATE
  `;

  return lockedRows.length > 0;
}

async function updatePurchaseOrderStatus(
  db: Prisma.TransactionClient,
  purchaseOrderId: number,
) {
  const purchaseOrder = await db.purchaseOrder.findUnique({
    where: {
      id: purchaseOrderId,
    },
    include: {
      items: true,
    },
  });

  if (!purchaseOrder) {
    return;
  }

  if (FIXED_PURCHASE_ORDER_STATUSES.includes(purchaseOrder.status)) {
    return;
  }

  const receivings = await db.receiving.findMany({
    where: {
      purchaseOrderId,
    },
    include: {
      items: true,
    },
  });

  const totalReceivedByItem = new Map<number, number>();

  for (const receiving of receivings) {
    for (const receivingItem of receiving.items) {
      const currentQuantity =
        totalReceivedByItem.get(receivingItem.purchaseOrderItemId) ?? 0;

      totalReceivedByItem.set(
        receivingItem.purchaseOrderItemId,
        currentQuantity + receivingItem.quantityReceived,
      );
    }
  }

  const allItemsReceived = purchaseOrder.items.every((purchaseOrderItem) => {
    const totalReceived = totalReceivedByItem.get(purchaseOrderItem.id) ?? 0;

    return totalReceived >= purchaseOrderItem.quantityOrdered;
  });

  const anyItemReceived = purchaseOrder.items.some((purchaseOrderItem) => {
    const totalReceived = totalReceivedByItem.get(purchaseOrderItem.id) ?? 0;

    return totalReceived > 0;
  });

  const newStatus = allItemsReceived
    ? "RECEIVED"
    : anyItemReceived
      ? "PARTIALLY_RECEIVED"
      : "OPEN";

  await db.purchaseOrder.update({
    where: {
      id: purchaseOrderId,
    },
    data: {
      status: newStatus,
    },
  });
}

//Post the receiving

app.post("/receivings", async (req, res) => {
  try {
    const { purchaseOrderId, epCount, items } = req.body ?? {};

    if (!Number.isInteger(purchaseOrderId) || purchaseOrderId <= 0) {
      return res.status(400).json({
        error: "Valid purchaseOrderId is required",
      });
    }

    // EP Kasser: null or missing means "left empty" and is stored as null,
    // never as 0. It has no effect on any quantity.
    const parsedEpCount = parseEpCount(epCount);

    if (parsedEpCount === undefined) {
      return res.status(400).json({
        error: "epCount must be empty (null) or a whole number of 0 or more",
      });
    }

    // Always the logged-in user; anything sent in the body is ignored.
    const receivedById = res.locals.auth!.user.id;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        error: "At least one receiving item is required",
      });
    }

    // Validate, create the receiving and update the PO status atomically.
    const { receiving, purchaseOrder, previouslyReceivedByItem } =
      await prisma.$transaction(
        async (tx) => {
          // Lock the PO row so concurrent receivings for the same PO run
          // one at a time and always see each other's committed quantities.
          if (!(await lockPurchaseOrder(tx, purchaseOrderId))) {
            throw new HttpError(404, "Purchase order not found");
          }

          const purchaseOrder = await tx.purchaseOrder.findUnique({
            where: {
              id: purchaseOrderId,
            },
            include: {
              items: true,
            },
          });

          if (!purchaseOrder) {
            throw new HttpError(404, "Purchase order not found");
          }

          if (
            !RECEIVABLE_PURCHASE_ORDER_STATUSES.includes(purchaseOrder.status)
          ) {
            throw new HttpError(
              409,
              `Purchase order is not open for receiving (status: ${purchaseOrder.status})`,
            );
          }

          // Get all previous receiving records for this purchase order.
          const previousReceivings = await tx.receiving.findMany({
            where: {
              purchaseOrderId,
            },
            include: {
              items: true,
            },
          });

          // Calculate the total quantity previously received for each PO item.
          const previouslyReceivedByItem = new Map<number, number>();

          for (const receiving of previousReceivings) {
            for (const receivingItem of receiving.items) {
              const currentQuantity =
                previouslyReceivedByItem.get(
                  receivingItem.purchaseOrderItemId,
                ) ?? 0;

              previouslyReceivedByItem.set(
                receivingItem.purchaseOrderItemId,
                currentQuantity + receivingItem.quantityReceived,
              );
            }
          }

          const seenPurchaseOrderItemIds = new Set<number>();

          // The checked lines, as they will be saved.
          const linesToSave: {
            purchaseOrderItemId: number;
            quantityReceived: number;
            quantityExpected: number;
            reasonCode: string | null;
            actionStatus: string | null;
          }[] = [];

          // Validate each receiving item.
          for (const item of items) {
            if (
              typeof item !== "object" ||
              item === null ||
              !Number.isInteger(item.purchaseOrderItemId) ||
              item.purchaseOrderItemId <= 0
            ) {
              throw new HttpError(
                400,
                "Each item must have a valid purchaseOrderItemId",
              );
            }

            // Each PO item may appear only once, otherwise the remaining
            // quantity check below would be bypassed.
            if (seenPurchaseOrderItemIds.has(item.purchaseOrderItemId)) {
              throw new HttpError(
                400,
                `Duplicate purchaseOrderItemId ${item.purchaseOrderItemId} in request`,
              );
            }

            seenPurchaseOrderItemIds.add(item.purchaseOrderItemId);

            const purchaseOrderItem = purchaseOrder.items.find(
              (poItem) => poItem.id === item.purchaseOrderItemId,
            );

            if (!purchaseOrderItem) {
              throw new HttpError(
                400,
                "Receiving item does not belong to the purchase order",
              );
            }

            const previouslyReceived =
              previouslyReceivedByItem.get(item.purchaseOrderItemId) ?? 0;

            // What was still expected before this delivery. The delivered
            // quantity is compared with this; over-delivery is allowed with
            // a fitting reason and an action (see validateReceivingLine).
            const quantityExpected = outstandingQuantity(
              purchaseOrderItem.quantityOrdered,
              previouslyReceived,
            );

            const result = validateReceivingLine(item, quantityExpected);

            if (!result.ok) {
              throw new HttpError(400, result.error);
            }

            linesToSave.push({
              purchaseOrderItemId: item.purchaseOrderItemId,
              quantityExpected,
              ...result.value,
            });
          }

          const receiving = await tx.receiving.create({
            data: {
              purchaseOrderId,
              epCount: parsedEpCount,
              receivedById,
              items: {
                create: linesToSave,
              },
            },
            include: {
              purchaseOrder: true,
              items: true,
            },
          });

          await updatePurchaseOrderStatus(tx, purchaseOrderId);

          return { receiving, purchaseOrder, previouslyReceivedByItem };
        },
        {
          maxWait: 5000,
          timeout: 10000,
        },
      );

    const response = {
      ...receiving,
      items: receiving.items.map((item) => {
        const purchaseOrderItem = purchaseOrder.items.find(
          (poItem) => poItem.id === item.purchaseOrderItemId,
        );

        // Every saved line belongs to the PO (checked above).
        return {
          ...item,
          ...deliveryFigures({
            quantityOrdered: purchaseOrderItem!.quantityOrdered,
            previouslyReceived:
              previouslyReceivedByItem.get(item.purchaseOrderItemId) ?? 0,
            quantityReceived: item.quantityReceived,
            quantityExpected: item.quantityExpected,
          }),
        };
      }),
    };

    return res.status(201).json(response);
  } catch (error: any) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({
        error: error.message,
      });
    }

    console.error(error);

    // P2028: the transaction could not start or timed out (e.g. waiting
    // for the PO lock). It has been rolled back, so a retry is safe.
    if (error.code === "P2028") {
      return res.status(503).json({
        error: "Receiving is busy, please try again",
      });
    }

    return res.status(500).json({
      error: "Failed to create receiving record",
    });
  }
});
app.post(
  "/purchase-orders/:id/recalculate-status",
  requireAdmin,
  async (req, res) => {
    try {
      const purchaseOrderId = Number(req.params.id);

      if (!Number.isInteger(purchaseOrderId) || purchaseOrderId <= 0) {
        return res.status(400).json({
          error: "Valid purchase order id is required",
        });
      }

      // Lock the PO first so the recalculation can't interleave with a
      // receiving transaction and write a stale status.
      const status = await prisma.$transaction(
        async (tx) => {
          if (!(await lockPurchaseOrder(tx, purchaseOrderId))) {
            throw new HttpError(404, "Purchase order not found");
          }

          await updatePurchaseOrderStatus(tx, purchaseOrderId);

          const updatedPurchaseOrder = await tx.purchaseOrder.findUnique({
            where: {
              id: purchaseOrderId,
            },
          });

          return updatedPurchaseOrder?.status;
        },
        {
          maxWait: 5000,
          timeout: 10000,
        },
      );

      return res.status(200).json({
        message: "Purchase order status recalculated",
        status,
      });
    } catch (error: any) {
      if (error instanceof HttpError) {
        return res.status(error.status).json({
          error: error.message,
        });
      }

      console.error(error);

      if (error.code === "P2028") {
        return res.status(503).json({
          error: "Purchase order is busy, please try again",
        });
      }

      return res.status(500).json({
        error: "Failed to recalculate purchase order status",
      });
    }
  },
);

// Get receiving records

app.get("/receivings", async (req, res) => {
  try {
    const receivings = await prisma.receiving.findMany({
      include: {
        purchaseOrder: {
          include: {
            supplier: true,
            items: {
              include: {
                product: true,
              },
            },
          },
        },
        receivedBy: RECEIVED_BY_SELECT,
        items: {
          include: {
            purchaseOrderItem: {
              include: {
                product: true,
              },
            },
          },
        },
      },
      orderBy: {
        receivedAt: "desc",
      },
    });

    // This list holds every receiving, so it is each line's full history.
    const allItems = receivings.flatMap((receiving) => receiving.items);
    const figures = deliveryFiguresByItem(
      allItems,
      new Map(
        allItems.map((item) => [
          item.purchaseOrderItemId,
          item.purchaseOrderItem.quantityOrdered,
        ]),
      ),
    );

    const response = receivings.map((receiving) => ({
      ...receiving,
      items: receiving.items.map((item) => ({
        ...item,
        ...figures.get(item.id),
      })),
    }));

    res.json(response);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Failed to fetch receiving records",
    });
  }
});

// Open PO lines for the receiving screen, with what has been delivered so
// far added up on the server. `search` (optional) matches a PO number or an
// article number, case-insensitively, so a scanned article number finds its
// lines. A line matches when its PO number or its own article number does.
// Lines with nothing outstanding are included: an over-delivery can still
// be recorded on them while the PO is open.
const MAX_OPEN_LINES_SEARCH_LENGTH = 100;

app.get("/receivings/open-lines", async (req, res) => {
  try {
    const rawSearch = req.query.search ?? "";

    if (
      typeof rawSearch !== "string" ||
      rawSearch.length > MAX_OPEN_LINES_SEARCH_LENGTH
    ) {
      return res.status(400).json({
        error: `search must be text of at most ${MAX_OPEN_LINES_SEARCH_LENGTH} characters`,
      });
    }

    const search = rawSearch.trim();
    const contains = { contains: search, mode: "insensitive" } as const;

    const purchaseOrders = await prisma.purchaseOrder.findMany({
      where: {
        status: { in: RECEIVABLE_PURCHASE_ORDER_STATUSES },
        ...(search
          ? {
              OR: [
                { poNumber: contains },
                { items: { some: { product: { articleNumber: contains } } } },
              ],
            }
          : {}),
      },
      include: {
        supplier: true,
        items: { include: { product: true }, orderBy: { id: "asc" } },
      },
      orderBy: [{ expectedDeliveryDate: "asc" }, { poNumber: "asc" }],
    });

    const needle = search.toLowerCase();
    const matches = (value: string) => value.toLowerCase().includes(needle);

    const lines = purchaseOrders.flatMap((purchaseOrder) =>
      purchaseOrder.items
        .filter(
          (item) =>
            !search ||
            matches(purchaseOrder.poNumber) ||
            matches(item.product.articleNumber),
        )
        .map((item) => ({ purchaseOrder, item })),
    );

    const receivedTotals = await loadReceivedTotals(
      lines.map(({ item }) => item.id),
    );

    res.json(
      lines.map(({ purchaseOrder, item }) => {
        const previouslyReceived = receivedTotals.get(item.id) ?? 0;

        return {
          purchaseOrderItemId: item.id,
          purchaseOrderId: purchaseOrder.id,
          poNumber: purchaseOrder.poNumber,
          purchaseOrderStatus: purchaseOrder.status,
          expectedDeliveryDate: purchaseOrder.expectedDeliveryDate,
          supplierName: purchaseOrder.supplier.name,
          articleNumber: item.product.articleNumber,
          productName: item.product.name,
          quantityOrdered: item.quantityOrdered,
          previouslyReceived,
          quantityExpected: outstandingQuantity(
            item.quantityOrdered,
            previouslyReceived,
          ),
          totalDifference: previouslyReceived - item.quantityOrdered,
        };
      }),
    );
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Failed to fetch open purchase order lines",
    });
  }
});

// Get end-of-day receiving report
app.get("/receivings/report", async (req, res) => {
  try {
    const date = String(req.query.date ?? "");

    // A warehouse day: midnight to midnight Europe/Copenhagen time.
    const day = warehouseDayRange(date);

    if (!day) {
      return res.status(400).json({
        error: "Valid date is required in YYYY-MM-DD format",
      });
    }

    const receivings = await prisma.receiving.findMany({
      where: {
        receivedAt: {
          gte: day.start,
          lt: day.end,
        },
      },
      include: {
        purchaseOrder: {
          include: {
            supplier: true,
          },
        },
        receivedBy: RECEIVED_BY_SELECT,
        items: {
          include: {
            purchaseOrderItem: {
              include: {
                product: true,
              },
            },
          },
        },
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    });

    const figures = await loadDeliveryFigures(prisma, [
      ...new Set(
        receivings.flatMap((r) =>
          r.items.map((item) => item.purchaseOrderItemId),
        ),
      ),
    ]);

    // One row per delivered PO line. Field meanings:
    //   quantityExpected / remainingQuantity  outstanding before this delivery
    //                                         (remainingQuantity is kept for
    //                                         existing report exports)
    //   difference       quantityReceived - quantityExpected
    //   totalDifference  total delivered on the line so far - quantityOrdered
    const reportRows = receivings.flatMap((receiving) =>
      receiving.items.map((item) => {
        const figure = figures.get(item.id)!;

        return {
          day: warehouseDate(receiving.receivedAt),
          receivingId: receiving.id,
          receivedAt: receiving.receivedAt,
          receivedBy: receiving.receivedBy?.email ?? null,
          purchaseOrderId: receiving.purchaseOrderId,
          poNumber: receiving.purchaseOrder.poNumber,
          supplier: receiving.purchaseOrder.supplier.name,
          purchaseOrderItemId: item.purchaseOrderItemId,
          articleNumber: item.purchaseOrderItem.product.articleNumber,
          product: item.purchaseOrderItem.product.name,
          quantityOrdered: item.purchaseOrderItem.quantityOrdered,
          previouslyReceived: figure.previouslyReceived,
          quantityExpected: figure.quantityExpected,
          quantityReceived: item.quantityReceived,
          remainingQuantity: figure.quantityExpected,
          difference: figure.difference,
          totalReceived: figure.totalReceived,
          totalDifference: figure.totalDifference,
          reasonCode: item.reasonCode,
          actionStatus: item.actionStatus,
          epCount: receiving.epCount,
        };
      }),
    );

    // Lines expected on this day that have no delivery entered on this day.
    // These are "not entered", which is different from a line entered as 0
    // delivered (that one is a row above). Expected delivery dates are stored
    // as calendar dates (midnight UTC), as the purchase order pages show them.
    const receivedTodayLineIds = new Set(
      reportRows.map((row) => row.purchaseOrderItemId),
    );
    const expectedDayStart = new Date(`${date}T00:00:00.000Z`);
    const expectedDayEnd = new Date(
      expectedDayStart.getTime() + 24 * 60 * 60 * 1000,
    );

    const expectedPurchaseOrders = await prisma.purchaseOrder.findMany({
      where: {
        status: { in: RECEIVABLE_PURCHASE_ORDER_STATUSES },
        expectedDeliveryDate: { gte: expectedDayStart, lt: expectedDayEnd },
      },
      include: {
        supplier: true,
        items: { include: { product: true }, orderBy: { id: "asc" } },
      },
      orderBy: { poNumber: "asc" },
    });

    const receivedTotals = await loadReceivedTotals(
      expectedPurchaseOrders.flatMap((po) => po.items.map((item) => item.id)),
    );

    const notReceived = expectedPurchaseOrders.flatMap((purchaseOrder) =>
      purchaseOrder.items
        .map((item) => {
          const previouslyReceived = receivedTotals.get(item.id) ?? 0;

          return {
            purchaseOrderId: purchaseOrder.id,
            poNumber: purchaseOrder.poNumber,
            supplier: purchaseOrder.supplier.name,
            expectedDeliveryDate: purchaseOrder.expectedDeliveryDate,
            purchaseOrderItemId: item.id,
            articleNumber: item.product.articleNumber,
            product: item.product.name,
            quantityOrdered: item.quantityOrdered,
            previouslyReceived,
            quantityExpected: outstandingQuantity(
              item.quantityOrdered,
              previouslyReceived,
            ),
          };
        })
        .filter(
          (line) =>
            line.quantityExpected > 0 &&
            !receivedTodayLineIds.has(line.purchaseOrderItemId),
        ),
    );

    const totalPurchaseOrders = new Set(
      reportRows.map((row) => row.purchaseOrderId),
    ).size;

    const totalItems = reportRows.length;

    const totalDelivered = reportRows.reduce(
      (total, row) => total + row.quantityReceived,
      0,
    );

    // Empty EP Kasser values (null) count as nothing.
    const totalEpKasser = receivings.reduce(
      (total, receiving) => total + (receiving.epCount ?? 0),
      0,
    );

    const totalDiscrepancies = reportRows.filter(
      (row) => row.difference !== 0,
    ).length;

    return res.status(200).json({
      date,
      timeZone: WAREHOUSE_TIME_ZONE,
      summary: {
        totalPurchaseOrders,
        totalItems,
        totalDelivered,
        totalEpKasser,
        totalDiscrepancies,
        totalNotReceived: notReceived.length,
      },
      rows: reportRows,
      notReceived,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: "Failed to generate end-of-day receiving report",
    });
  }
});

//Get a receiving by id
app.get("/receivings/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        error: "Invalid receiving id",
      });
    }

    const receiving = await prisma.receiving.findUnique({
      where: {
        id,
      },
      include: {
        purchaseOrder: {
          include: {
            supplier: true,
          },
        },
        receivedBy: RECEIVED_BY_SELECT,
        items: {
          include: {
            purchaseOrderItem: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    if (!receiving) {
      return res.status(404).json({
        error: "Receiving record not found",
      });
    }

    // Uses each line's full history, so a later delivery's difference is
    // measured against what was still outstanding, not the whole order.
    const figures = await loadDeliveryFigures(
      prisma,
      receiving.items.map((item) => item.purchaseOrderItemId),
    );

    const response = {
      ...receiving,
      items: receiving.items.map((item) => ({
        ...item,
        ...figures.get(item.id),
      })),
    };

    res.json(response);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: "Failed to fetch receiving record",
    });
  }
});

//User management (ADMIN only)

const USER_ADMIN_STATUS = {
  invalid: 400,
  "not-found": 404,
  conflict: 409,
  forbidden: 403,
} as const;

// Logs only an error code: a database error's message can quote the query,
// and these queries can include a password hash.
function sendUserAdminError(
  res: express.Response,
  error: unknown,
  message: string,
) {
  if (error instanceof UserAdminError) {
    const text = error.message.charAt(0).toUpperCase() + error.message.slice(1);
    return res.status(USER_ADMIN_STATUS[error.kind]).json({ error: text });
  }

  console.error(
    `[users] ${message} (code ${(error as { code?: unknown } | null)?.code ?? "unknown"})`,
  );

  return res.status(500).json({ error: message });
}

// The email of the user named in the URL, or a refusal.
async function emailFromUserId(idParam: string | string[]) {
  const id = Number(idParam);

  if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new UserAdminError("Invalid user id", "invalid");
  }

  const user = await prisma.user.findUnique({
    where: { id },
    select: { email: true },
  });

  if (!user) {
    throw new UserAdminError("User not found", "not-found");
  }

  return user.email;
}

app.get("/users", requireAdmin, async (req, res) => {
  try {
    res.json(await listUsers(prisma));
  } catch (error) {
    sendUserAdminError(res, error, "Failed to fetch users");
  }
});

app.post("/users", requireAdmin, async (req, res) => {
  try {
    const { email, password } = (req.body ?? {}) as {
      email?: unknown;
      password?: unknown;
    };

    if (typeof email !== "string" || typeof password !== "string") {
      throw new UserAdminError("Email and password are required", "invalid");
    }

    res
      .status(201)
      .json(await createWarehouseUser(prisma, { email, password }));
  } catch (error) {
    sendUserAdminError(res, error, "Failed to create user");
  }
});

app.post("/users/:id/reset-password", requireAdmin, async (req, res) => {
  try {
    const { password } = (req.body ?? {}) as { password?: unknown };

    if (typeof password !== "string") {
      throw new UserAdminError("Password is required", "invalid");
    }

    const email = await emailFromUserId(req.params.id);
    res.json(await resetUserPassword(prisma, { email, password }));
  } catch (error) {
    sendUserAdminError(res, error, "Failed to reset password");
  }
});

app.post("/users/:id/deactivate", requireAdmin, async (req, res) => {
  try {
    res.json(
      await deactivateUser(prisma, {
        email: await emailFromUserId(req.params.id),
      }),
    );
  } catch (error) {
    sendUserAdminError(res, error, "Failed to deactivate user");
  }
});

app.post("/users/:id/reactivate", requireAdmin, async (req, res) => {
  try {
    res.json(
      await reactivateUser(prisma, {
        email: await emailFromUserId(req.params.id),
      }),
    );
  } catch (error) {
    sendUserAdminError(res, error, "Failed to reactivate user");
  }
});

export default app;
