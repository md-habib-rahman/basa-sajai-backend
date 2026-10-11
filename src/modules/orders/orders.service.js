import { prisma } from "../../config/db.js";
import { paginate } from "../../common/utils/paginate.js";
import { generateOrderNumber } from "./generateOrderNumber.js";
import { steadfastService } from "../steadfast/steadfast.service.js";

const MAX_INT = 2147483647; // Order.consignmentId is a Postgres INT

const httpError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const num = (v) => Number(v || 0);

const resolveUnitPrice = (item, product) =>
  item.unitPrice !== undefined &&
  item.unitPrice !== null &&
  item.unitPrice !== ""
    ? Number(item.unitPrice)
    : product.actualSellingPrice || product.sellingPrice;

/**
 * Builds one OrderItem row. The per-item discount is capped at the line's
 * gross value so a line total can never go negative.
 * total = quantity * unitPrice - itemDiscount
 */
const buildLine = (item, product) => {
  const quantity = Number(item.quantity);
  const unitPrice = resolveUnitPrice(item, product);
  const gross = unitPrice * quantity;
  const itemDiscount = Math.min(Math.max(num(item.itemDiscount), 0), gross);

  return {
    productId: product.id,
    title: product.title,
    quantity,
    unitPrice,
    itemDiscount,
    total: gross - itemDiscount,
  };
};

/**
 * Order-level totals, always calculated on the server.
 * - New clients send `otherDiscount` (order-level discount only).
 * - Older clients only send a combined `discountAmount`; the item discounts are
 *   subtracted from it to get the order-level part.
 */
const computeTotals = (lines, { deliveryFee, discountAmount, otherDiscount }) => {
  const itemsNet = lines.reduce((sum, l) => sum + l.total, 0);
  const itemDiscountTotal = lines.reduce((sum, l) => sum + l.itemDiscount, 0);

  const extraDiscount =
    otherDiscount !== undefined && otherDiscount !== null
      ? Math.max(0, num(otherDiscount))
      : Math.max(0, num(discountAmount) - itemDiscountTotal);

  const delivery = num(deliveryFee);

  return {
    deliveryFee: delivery,
    discountAmount: itemDiscountTotal + extraDiscount,
    totalAmount: Math.max(0, itemsNet - extraDiscount + delivery),
  };
};

export const orderService = {
  async getAllOrders({ page = 1, limit = 10, search = "", status = "" }) {
    const where = {
      deletedAt: null, // Exclude soft-deleted orders
    };

    if (search) {
      where.OR = [
        { orderNumber: { contains: search, mode: "insensitive" } },
        { customerName: { contains: search, mode: "insensitive" } },
        { customerPhone: { contains: search, mode: "insensitive" } },
      ];
    }

    if (status && status !== "ALL") {
      where.status = status;
    }

    return await paginate(prisma.order, {
      page,
      limit,
      where,
      orderBy: { createdAt: "desc" },
      include: { items: { include: { product: true } } },
    });
  },

  async getOrderById(id) {
    const order = await prisma.order.findFirst({
      where: { id, deletedAt: null },
      include: { items: { include: { product: true } } },
    });

    if (!order) {
      throw new Error("Order not found");
    }

    return order;
  },

  async createOrder(data, userId = null) {
    const {
      customerName,
      customerPhone,
      shippingAddress,
      deliveryFee = 0,
      discountAmount = 0,
      otherDiscount,
      items = [],
      notes,
    } = data;

    const orderNumber = await generateOrderNumber();

    const preparedItems = [];

    // Pre-validate stock availability for all products before transaction
    for (const item of items) {
      const product = await prisma.product.findFirst({
        where: { id: item.productId, deletedAt: null },
      });

      if (!product) {
        throw new Error(`Product not found or inactive: ${item.productId}`);
      }

      if (product.stockQuantity < Number(item.quantity)) {
        throw new Error(
          `Insufficient stock for "${product.title}". Requested: ${item.quantity}, Available: ${product.stockQuantity}`,
        );
      }

      preparedItems.push(buildLine(item, product));
    }

    const totals = computeTotals(preparedItems, {
      deliveryFee,
      discountAmount,
      otherDiscount,
    });

    return await prisma.$transaction(async (tx) => {
      // 1. Create Order
      const newOrder = await tx.order.create({
        data: {
          orderNumber,
          customerName,
          customerPhone,
          shippingAddress,
          deliveryFee: totals.deliveryFee,
          discountAmount: totals.discountAmount,
          totalAmount: totals.totalAmount,
          notes: notes || null,
          items: {
            create: preparedItems,
          },
        },
        include: { items: { include: { product: true } } },
      });

      // 2. Decrement Product Stock & Create Inventory Logs
      for (const item of preparedItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            stockQuantity: {
              decrement: item.quantity,
            },
          },
        });

        await tx.inventoryLog.create({
          data: {
            productId: item.productId,
            orderId: newOrder.id,
            userId,
            changeType: "ORDER_CREATED",
            quantityChange: -item.quantity,
            note: `Deducted ${item.quantity} units for Order #${newOrder.orderNumber}`,
          },
        });
      }

      return newOrder;
    });
  },

  async updateOrder(id, data, userId = null) {
    const {
      customerName,
      customerPhone,
      shippingAddress,
      deliveryFee = 0,
      discountAmount = 0,
      otherDiscount,
      status,
      notes,
      items = [],
    } = data;

    // Fetch existing order with current items
    const existingOrder = await prisma.order.findFirst({
      where: { id, deletedAt: null },
      include: { items: true },
    });

    if (!existingOrder) {
      throw new Error("Order not found");
    }

    // 1. Pre-validate stock availability for the NEW items
    // Account for stock that will be returned from existing items if they overlap
    const preparedItems = [];

    for (const item of items) {
      const product = await prisma.product.findFirst({
        where: { id: item.productId, deletedAt: null },
      });

      if (!product) {
        throw new Error(`Product not found or inactive: ${item.productId}`);
      }

      // Calculate how many items of this product were previously reserved in this order
      const existingLineItem = existingOrder.items.find(
        (i) => i.productId === item.productId,
      );
      const previouslyReserved = existingLineItem
        ? existingLineItem.quantity
        : 0;
      const effectiveAvailableStock =
        product.stockQuantity + previouslyReserved;

      if (effectiveAvailableStock < Number(item.quantity)) {
        throw new Error(
          `Insufficient stock for "${product.title}". Requested: ${item.quantity}, Available: ${effectiveAvailableStock}`,
        );
      }

      preparedItems.push(buildLine(item, product));
    }

    const totals = computeTotals(preparedItems, {
      deliveryFee,
      discountAmount,
      otherDiscount,
    });

    // Execute atomic update transaction
    return await prisma.$transaction(async (tx) => {
      // Step A: Revert old product stock reserves
      for (const oldItem of existingOrder.items) {
        await tx.product.update({
          where: { id: oldItem.productId },
          data: {
            stockQuantity: {
              increment: oldItem.quantity,
            },
          },
        });

        await tx.inventoryLog.create({
          data: {
            productId: oldItem.productId,
            orderId: existingOrder.id,
            userId,
            changeType: "ORDER_EDIT",
            quantityChange: oldItem.quantity,
            note: `Returned ${oldItem.quantity} units for edit on Order #${existingOrder.orderNumber}`,
          },
        });
      }

      // Step B: Clear old order line items
      await tx.orderItem.deleteMany({
        where: { orderId: id },
      });

      // Step C: Deduct stock for new order line items & log
      for (const newItem of preparedItems) {
        await tx.product.update({
          where: { id: newItem.productId },
          data: {
            stockQuantity: {
              decrement: newItem.quantity,
            },
          },
        });

        await tx.inventoryLog.create({
          data: {
            productId: newItem.productId,
            orderId: existingOrder.id,
            userId,
            changeType: "ORDER_EDIT",
            quantityChange: -newItem.quantity,
            note: `Re-allocated ${newItem.quantity} units for Order #${existingOrder.orderNumber}`,
          },
        });
      }

      // Step D: Update Order record
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          customerName: customerName ?? existingOrder.customerName,
          customerPhone: customerPhone ?? existingOrder.customerPhone,
          shippingAddress: shippingAddress ?? existingOrder.shippingAddress,
          deliveryFee: totals.deliveryFee,
          discountAmount: totals.discountAmount,
          totalAmount: totals.totalAmount,
          status: status || existingOrder.status,
          notes: notes !== undefined ? notes : existingOrder.notes,
          items: {
            create: preparedItems,
          },
        },
        include: { items: { include: { product: true } } },
      });

      return updatedOrder;
    });
  },

  async updateOrderStatus(id, { status, actualReceivedAmount }) {
    const updateData = {};

    if (status !== undefined && status !== null) {
      updateData.status = status;
    }

    if (actualReceivedAmount !== undefined) {
      updateData.actualReceivedAmount =
        actualReceivedAmount === "" || actualReceivedAmount === null
          ? null
          : Number(actualReceivedAmount);
    }

    const updatedOrder = await prisma.order.update({
      where: { id },
      data: updateData,
      include: { items: true },
    });

    const creditAmount =
      updatedOrder.actualReceivedAmount !== null &&
      updatedOrder.actualReceivedAmount !== undefined
        ? updatedOrder.actualReceivedAmount
        : updatedOrder.totalAmount;

    if (updatedOrder.status === "DELIVERED") {
      const existingTx = await prisma.bankTransaction.findFirst({
        where: { orderId: updatedOrder.id },
      });

      if (existingTx) {
        await prisma.bankTransaction.update({
          where: { id: existingTx.id },
          data: {
            amount: creditAmount,
            description: `Auto-Credit: Order #${updatedOrder.orderNumber} Delivered`,
            referenceNo: updatedOrder.orderNumber,
          },
        });
      } else {
        await prisma.bankTransaction.create({
          data: {
            orderId: updatedOrder.id,
            description: `Auto-Credit: Order #${updatedOrder.orderNumber} Delivered`,
            type: "INFLOW",
            amount: creditAmount,
            referenceNo: updatedOrder.orderNumber,
            notes: `Auto-generated credit upon delivery for customer ${updatedOrder.customerName}`,
          },
        });
      }
    } else {
      // If status changed away from DELIVERED, remove auto-credit entry
      await prisma.bankTransaction.deleteMany({
        where: { orderId: updatedOrder.id },
      });
    }

    return updatedOrder;
  },

  async softDeleteOrder(orderId, userId = null) {
    return await prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, deletedAt: null },
        include: { items: true },
      });

      if (!order) {
        throw new Error("Order not found or already deleted");
      }

      // Revert stock and write inventory log if order was not already cancelled
      if (order.status !== "CANCELLED") {
        for (const item of order.items) {
          await tx.product.update({
            where: { id: item.productId },
            data: { stockQuantity: { increment: item.quantity } },
          });

          await tx.inventoryLog.create({
            data: {
              productId: item.productId,
              orderId: order.id,
              userId,
              changeType: "ORDER_CANCELLED",
              quantityChange: item.quantity,
              note: `Stock restored from soft-deleted Order #${order.orderNumber}`,
            },
          });
        }
      }

      // Remove bank transaction auto-credits if any
      await tx.bankTransaction.deleteMany({
        where: { orderId: order.id },
      });

      // Soft delete order
      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          deletedAt: new Date(),
          status: "CANCELLED",
        },
      });

      return updatedOrder;
    });
  },

  async deleteOrder(id, userId = null) {
    return await this.softDeleteOrder(id, userId);
  },

  async sendToSteadfast(orderId) {
    const order = await prisma.order.findFirst({
      where: { id: orderId, deletedAt: null },
      include: { items: true },
    });

    if (!order) {
      throw new Error("Order not found or deleted");
    }

    if (order.consignmentId) {
      throw new Error(
        `Order #${order.orderNumber} is already sent to Steadfast (Consignment ID: ${order.consignmentId})`,
      );
    }

    const response = await steadfastService.createConsignment({
      invoice: order.orderNumber,
      recipient_name: order.customerName,
      recipient_phone: order.customerPhone,
      recipient_address: order.shippingAddress,
      cod_amount: order.totalAmount,
      note: order.notes || "",
    });

    if (response.status !== 200 || !response.consignment) {
      throw new Error(
        response.message || "Failed to create consignment with Steadfast",
      );
    }

    const consignment = response.consignment;

    return await prisma.order.update({
      where: { id: orderId },
      data: {
        consignmentId: consignment.consignment_id,
        trackingCode: consignment.tracking_code,
        courierStatus: consignment.status || "in_review",
        sentToCourierAt: new Date(),
        status: "SHIPPED",
      },
    });
  },

  /**
   * Manually set or clear the courier consignment ID.
   * - empty / null  -> clears the CID (order can be sent to Steadfast again)
   * - numeric value -> saved as the CID; sync-steadfast works with it
   * Order status is not changed. trackingCode/courierStatus belong to the old
   * CID, so they are reset; the sync button refills courierStatus.
   */
  async setConsignmentId(orderId, rawValue) {
    const order = await prisma.order.findFirst({
      where: { id: orderId, deletedAt: null },
    });

    if (!order) {
      throw httpError("Order not found or deleted", 404);
    }

    const text =
      rawValue === null || rawValue === undefined ? "" : String(rawValue).trim();

    if (text === "") {
      return await prisma.order.update({
        where: { id: orderId },
        data: {
          consignmentId: null,
          trackingCode: null,
          courierStatus: null,
          sentToCourierAt: null,
        },
      });
    }

    if (!/^\d+$/.test(text)) {
      throw httpError("Consignment ID must contain digits only");
    }

    const cid = Number(text);
    if (cid <= 0 || cid > MAX_INT) {
      throw httpError("Consignment ID is out of the allowed range");
    }

    if (cid === order.consignmentId) return order;

    // Includes soft-deleted orders, because the unique index covers them too
    const duplicate = await prisma.order.findFirst({
      where: { consignmentId: cid, id: { not: orderId } },
      select: { orderNumber: true },
    });

    if (duplicate) {
      throw httpError(
        `Consignment ID ${cid} is already assigned to Order #${duplicate.orderNumber}`,
        409,
      );
    }

    try {
      return await prisma.order.update({
        where: { id: orderId },
        data: {
          consignmentId: cid,
          trackingCode: null,
          courierStatus: null,
        },
      });
    } catch (err) {
      // Lost a race with another request between the check and the update
      if (err.code === "P2002") {
        throw httpError(
          `Consignment ID ${cid} is already assigned to another order`,
          409,
        );
      }
      throw err;
    }
  },

  async syncSteadfastStatus(orderId) {
    const order = await prisma.order.findFirst({
      where: { id: orderId, deletedAt: null },
    });

    if (!order || !order.consignmentId) {
      throw new Error("Order has no consignment ID to track");
    }

    const response = await steadfastService.getStatusByCid(order.consignmentId);
    const courierStatus = response.delivery_status || response.status;

    let mappedStatus = order.status;
    const lower = (courierStatus || "").toLowerCase();
    if (lower === "delivered") mappedStatus = "DELIVERED";
    if (lower === "cancelled") mappedStatus = "CANCELLED";

    await prisma.order.update({
      where: { id: orderId },
      data: { courierStatus },
    });

    return await this.updateOrderStatus(orderId, { status: mappedStatus });
  },

  async searchCustomerSuggestions(query = "") {
    if (!query || query.trim().length < 2) return [];

    // Find distinct customer details from previous orders matching name or phone
    const orders = await prisma.order.findMany({
      where: {
        deletedAt: null,
        OR: [
          { customerName: { contains: query, mode: "insensitive" } },
          { customerPhone: { contains: query, mode: "insensitive" } },
        ],
      },
      select: {
        customerName: true,
        customerPhone: true,
        shippingAddress: true,
      },
      take: 20,
      orderBy: { createdAt: "desc" },
    });

    // Deduplicate results by phone number (or name)
    const uniqueMap = new Map();
    orders.forEach((o) => {
      const key = o.customerPhone || o.customerName;
      if (key && !uniqueMap.has(key)) {
        uniqueMap.set(key, {
          customerName: o.customerName,
          customerPhone: o.customerPhone,
          shippingAddress: o.shippingAddress || "",
        });
      }
    });

    return Array.from(uniqueMap.values()).slice(0, 5); // Return top 5 suggestions
  },
};