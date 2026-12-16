import { Prisma } from '@prisma/client';
import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_INT = 2147483647;
const MAX_DECIMAL_AMOUNT = new Prisma.Decimal('99999999.99');
const FREE_DELIVERY_THRESHOLD = new Prisma.Decimal('49.00');
const DELIVERY_FEE = new Prisma.Decimal('30.00');
const MAX_ITEM_COUNT = 100;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkoutError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseProductId(value) {
  let text;
  if (typeof value === 'string') {
    text = value.trim();
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    text = String(value);
  } else {
    return null;
  }

  if (!/^\d+$/.test(text)) return null;
  try {
    const id = BigInt(text);
    if (id <= 0n || id > MAX_BIGINT) return null;
    return id;
  } catch {
    return null;
  }
}

function parseOrderId(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try {
    const id = BigInt(value);
    return id > 0n && id <= MAX_BIGINT ? id : null;
  } catch {
    return null;
  }
}

function parseHouseholdCheckoutRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Checkout details must be a JSON object.' };
  }
  if (
    Object.keys(body).some((field) => !['addressId', 'householdId'].includes(field))
  ) {
    return { error: 'Group checkout contains unsupported fields.' };
  }
  if (typeof body.addressId !== 'string' || !body.addressId.trim()) {
    return { error: 'A valid addressId is required.' };
  }
  const householdId = parseOrderId(body.householdId);
  if (!householdId) return { error: 'A valid householdId is required.' };
  return { addressId: body.addressId.trim(), householdId };
}

function parseCheckoutRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Checkout details must be a JSON object.' };
  }

  const allowedFields = new Set(['addressId', 'items', 'paymentMethod']);
  if (Object.keys(body).some((field) => !allowedFields.has(field))) {
    return { error: 'Checkout contains unsupported fields.' };
  }

  if (
    body.paymentMethod !== undefined &&
    !['COD', 'cash_on_delivery'].includes(body.paymentMethod)
  ) {
    return { error: 'Only cash-on-delivery checkout is supported.' };
  }

  if (
    typeof body.addressId !== 'string' ||
    body.addressId.trim().length === 0 ||
    body.addressId.trim().length > 128
  ) {
    return { error: 'A valid addressId is required.' };
  }

  if (
    !Array.isArray(body.items) ||
    body.items.length === 0 ||
    body.items.length > MAX_ITEM_COUNT
  ) {
    return {
      error: `items must contain between 1 and ${MAX_ITEM_COUNT} entries.`,
    };
  }

  const quantities = new Map();
  for (const item of body.items) {
    if (
      item === null ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some(
        (field) => field !== 'productId' && field !== 'quantity',
      )
    ) {
      return { error: 'Each item must contain only productId and quantity.' };
    }

    const productId = parseProductId(item.productId);
    if (!productId) return { error: 'A product ID is invalid.' };
    if (
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > MAX_INT
    ) {
      return { error: 'Each item quantity must be a positive integer.' };
    }

    const key = productId.toString();
    const aggregateQuantity = (quantities.get(key) ?? 0) + item.quantity;
    if (!Number.isSafeInteger(aggregateQuantity) || aggregateQuantity > MAX_INT) {
      return { error: 'The total quantity for a product is invalid.' };
    }
    quantities.set(key, aggregateQuantity);
  }

  return {
    addressId: body.addressId.trim(),
    quantities,
  };
}

function completeAddress(address) {
  return (
    ['tag', 'houseNo', 'area', 'recipientName', 'phoneNumber'].every(
      (field) =>
        typeof address[field] === 'string' && address[field].trim().length > 0,
    ) &&
    (address.landmark === undefined || typeof address.landmark === 'string')
  );
}

function logDatabaseError(error) {
  console.error('COD checkout failed.', {
    name: error?.name ?? 'UnknownError',
    code: error?.code,
  });
}

function addressSnapshot(address) {
  return {
    id: address.id,
    tag: address.tag,
    house_no: address.houseNo,
    area: address.area,
    landmark: address.landmark ?? '',
    recipient_name: address.recipientName,
    phone_number: address.phoneNumber,
  };
}

export function createOrderController(database = prisma) {
  async function getTracking(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const orderId = parseOrderId(req.params.id);
    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'A valid order ID is required.',
      });
    }

    try {
      const order = await database.order.findFirst({
        where: {
          id: orderId,
          OR: [
            { userId },
            { household: { members: { some: { userId } } } },
          ],
        },
        select: {
          id: true,
          status: true,
          createdAt: true,
          totalAmount: true,
          householdId: true,
          householdName: true,
          userId: true,
          deliveryAddressSnapshot: true,
          assignedDeliveryPartnerId: true,
          deliveryPartner: { select: { fullName: true } },
          items: {
            orderBy: { id: 'asc' },
            select: {
              productId: true,
              productName: true,
              quantity: true,
              unitPrice: true,
            },
          },
        },
      });

      if (!order) {
        return res.status(404).json({
          success: false,
          message: 'Order not found for this account.',
        });
      }

      return res.status(200).json({
        success: true,
        data: {
          orderId: order.id.toString(),
          status: order.status,
          createdAt: order.createdAt.toISOString(),
          totalAmount: order.totalAmount.toFixed(2),
          isGroupOrder: order.householdId !== null,
          isPurchaser: order.userId === userId,
          householdId: order.householdId?.toString() ?? null,
          householdName: order.householdName,
          deliveryAddressSnapshot: order.deliveryAddressSnapshot,
          assignmentStatus: order.assignedDeliveryPartnerId
            ? 'assigned'
            : 'unassigned',
          deliveryPartner: order.deliveryPartner
            ? { name: order.deliveryPartner.fullName }
            : null,
          items: order.items.map((item) => ({
            productId: item.productId?.toString() ?? '',
            productName: item.productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice.toFixed(2),
          })),
        },
      });
    } catch (error) {
      console.error('Order tracking request failed.', {
        name: error?.name ?? 'UnknownError',
        code: error?.code,
      });
      return res.status(500).json({
        success: false,
        message: 'Unable to load order tracking.',
      });
    }
  }

  async function listMine(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    try {
      const orders = await database.order.findMany({
        where: {
          OR: [
            { userId },
            { household: { members: { some: { userId } } } },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          totalAmount: true,
          status: true,
          createdAt: true,
          deliveryAddressSnapshot: true,
          paymentMethod: true,
          paymentStatus: true,
          householdId: true,
          householdName: true,
          userId: true,
          items: {
            orderBy: { id: 'asc' },
            select: {
              productId: true,
              productName: true,
              quantity: true,
              unitPrice: true,
            },
          },
        },
      });

      return res.status(200).json({
        success: true,
        data: orders.map((order) => ({
          orderId: order.id.toString(),
          totalAmount: order.totalAmount.toFixed(2),
          status: order.status,
          createdAt: order.createdAt.toISOString(),
          deliveryAddressSnapshot: order.deliveryAddressSnapshot,
          paymentMethod: order.paymentMethod,
          paymentStatus: order.paymentStatus,
          isGroupOrder: order.householdId !== null,
          isPurchaser: order.userId === userId,
          householdId: order.householdId?.toString() ?? null,
          householdName: order.householdName,
          items: order.items.map((item) => ({
            productId: item.productId?.toString() ?? '',
            productName: item.productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice.toFixed(2),
          })),
        })),
      });
    } catch (error) {
      console.error('Order history request failed.', {
        name: error?.name ?? 'UnknownError',
        code: error?.code,
      });
      return res.status(500).json({
        success: false,
        message: 'Unable to load order history.',
      });
    }
  }

  async function checkout(req, res) {
    return createOrder(req, res, false);
  }

  async function householdCheckout(req, res) {
    return createOrder(req, res, true);
  }

  async function createOrder(req, res, isGroupOrder) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const parsed = isGroupOrder
      ? parseHouseholdCheckoutRequest(req.body)
      : parseCheckoutRequest(req.body);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    try {
      const checkoutResult = await database.$transaction(async (transaction) => {
        let household = null;
        let quantities = parsed.quantities;
        if (isGroupOrder) {
          const lockedHouseholds = await transaction.$queryRaw`
            SELECT id, name FROM public.households WHERE id = ${parsed.householdId} FOR UPDATE
          `;
          household = lockedHouseholds[0] ?? null;
          if (!household) throw checkoutError(404, 'Household not found.');
          const membership = await transaction.householdMember.findUnique({
            where: {
              householdId_userId: {
                householdId: parsed.householdId,
                userId,
              },
            },
            select: { householdId: true },
          });
          if (!membership) throw checkoutError(404, 'Household not found.');

          const basketItems = await transaction.sharedBasketItem.findMany({
            where: { householdId: parsed.householdId },
            orderBy: { productId: 'asc' },
            select: { productId: true, quantity: true },
          });
          if (basketItems.length === 0) {
            throw checkoutError(422, 'The household basket is empty.');
          }
          if (basketItems.length > MAX_ITEM_COUNT) {
            throw checkoutError(422, 'The household basket has too many items.');
          }
          quantities = new Map(
            basketItems.map((item) => [item.productId.toString(), item.quantity]),
          );
        }

        const address = await transaction.customerAddress.findUnique({
          where: {
            userId_id: {
              userId,
              id: parsed.addressId,
            },
          },
        });
        if (!address) throw checkoutError(404, 'Address not found.');
        if (!completeAddress(address)) {
          throw checkoutError(422, 'The selected address is incomplete.');
        }

        const productIds = [...quantities.keys()]
          .map((id) => BigInt(id))
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

        for (const productId of productIds) {
          await transaction.$queryRaw`
            SELECT id FROM public.products WHERE id = ${productId} FOR UPDATE
          `;
        }

        const products = await transaction.product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            name: true,
            price: true,
            stockQuantity: true,
            maxPurchaseQuantity: true,
            isAvailable: true,
            categoryId: true,
          },
        });

        const productsById = new Map(
          products.map((product) => [product.id.toString(), product]),
        );
        if (productsById.size !== productIds.length) {
          throw checkoutError(404, 'One or more products were not found.');
        }

        const categoryIds = [
          ...new Set(
            products
              .map((product) => product.categoryId?.toString())
              .filter(Boolean),
          ),
        ]
          .map((id) => BigInt(id))
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        for (const categoryId of categoryIds) {
          await transaction.$queryRaw`
            SELECT id FROM public.categories WHERE id = ${categoryId} FOR SHARE
          `;
        }

        const categories =
          categoryIds.length === 0
            ? []
            : await transaction.category.findMany({
                where: { id: { in: categoryIds } },
                select: { id: true, isActive: true },
              });
        const categoriesById = new Map(
          categories.map((category) => [category.id.toString(), category]),
        );

        const lines = [];
        let subtotal = new Prisma.Decimal('0.00');
        for (const productId of productIds) {
          const product = productsById.get(productId.toString());
          const quantity = quantities.get(productId.toString());
          const category = product.categoryId
            ? categoriesById.get(product.categoryId.toString())
            : null;

          if (
            !product.isAvailable ||
            (product.categoryId && !category?.isActive)
          ) {
            throw checkoutError(409, 'One or more products are unavailable.');
          }
          if (product.stockQuantity < quantity) {
            throw checkoutError(409, 'Insufficient stock for one or more products.');
          }
          if (product.maxPurchaseQuantity !== null && product.maxPurchaseQuantity !== undefined && quantity > product.maxPurchaseQuantity) {
            throw checkoutError(422, `Quantity for ${product.name} exceeds the per-order purchase limit.`);
          }

          const unitPrice = new Prisma.Decimal(product.price);
          if (unitPrice.lessThan(0)) {
            throw checkoutError(409, 'One or more products have invalid pricing.');
          }
          subtotal = subtotal.plus(unitPrice.times(quantity));
          lines.push({
            productId,
            productName: product.name,
            quantity,
            unitPrice,
          });
        }

        const deliveryFee = subtotal.lessThan(FREE_DELIVERY_THRESHOLD)
          ? DELIVERY_FEE
          : new Prisma.Decimal('0.00');
        const totalAmount = subtotal.plus(deliveryFee);
        if (totalAmount.greaterThan(MAX_DECIMAL_AMOUNT)) {
          throw checkoutError(422, 'The order total exceeds the supported limit.');
        }

        for (const line of lines) {
          const stockUpdate = await transaction.product.updateMany({
            where: {
              id: line.productId,
              isAvailable: true,
              stockQuantity: { gte: line.quantity },
            },
            data: {
              stockQuantity: { decrement: line.quantity },
            },
          });
          if (stockUpdate.count !== 1) {
            throw checkoutError(
              409,
              'Stock changed during checkout. Please try again.',
            );
          }
        }

        const order = await transaction.order.create({
          data: {
            userId,
            ...(isGroupOrder
              ? {
                  householdId: parsed.householdId,
                  householdName: household.name,
                }
              : {}),
            totalAmount,
            status: 'placed',
            deliveryAddressSnapshot: addressSnapshot(address),
            paymentMethod: 'COD',
            paymentStatus: 'pending',
            items: {
              create: lines.map((line) => ({
                productId: line.productId,
                productName: line.productName,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
              })),
            },
          },
          select: {
            id: true,
            status: true,
            paymentMethod: true,
            paymentStatus: true,
          },
        });
        if (isGroupOrder) {
          // Household basket mutations also lock the household row, so this
          // removes exactly the snapshot used to create the order.
          await transaction.sharedBasketItem.deleteMany({
            where: { householdId: parsed.householdId },
          });
        }
        return {
          order,
          subtotal,
          deliveryFee,
          totalAmount,
          householdName: household?.name ?? null,
        };
      });

      return res.status(201).json({
        success: true,
        data: {
          orderId: checkoutResult.order.id.toString(),
          status: checkoutResult.order.status,
          paymentMethod: checkoutResult.order.paymentMethod,
          paymentStatus: checkoutResult.order.paymentStatus,
          ...(isGroupOrder
            ? {
                isGroupOrder: true,
                householdId: parsed.householdId.toString(),
                householdName: checkoutResult.householdName,
              }
            : {}),
          subtotal: checkoutResult.subtotal.toFixed(2),
          deliveryFee: checkoutResult.deliveryFee.toFixed(2),
          totalAmount: checkoutResult.totalAmount.toFixed(2),
        },
      });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({
          success: false,
          message: error.message,
        });
      }

      logDatabaseError(error);
      return res.status(500).json({
        success: false,
        message: 'Unable to complete checkout.',
      });
    }
  }

  async function cancel(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated user.',
      });
    }

    const orderId = parseOrderId(req.params.id);
    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: 'A valid order ID is required.',
      });
    }

    try {
      const order = await database.$transaction(async (transaction) => {
        // Lock only an order owned by the authenticated customer. Concurrent
        // cancellation or fulfilment updates must wait and re-check its status.
        const lockedOrders = await transaction.$queryRaw`
          SELECT id FROM public.orders
          WHERE id = ${orderId} AND user_id = ${userId}
          FOR UPDATE
        `;
        if (lockedOrders.length === 0) {
          throw checkoutError(404, 'Order not found for this account.');
        }

        const current = await transaction.order.findUnique({
          where: { id: orderId },
          include: { items: true },
        });
        if (!current || current.userId !== userId) {
          throw checkoutError(404, 'Order not found for this account.');
        }
        if (current.status !== 'placed') {
          throw checkoutError(
            409,
            current.status === 'cancelled'
              ? 'This order has already been cancelled.'
              : 'Only placed orders can be cancelled.',
          );
        }

        const updated = await transaction.order.updateMany({
          where: { id: orderId, userId, status: 'placed' },
          data: { status: 'cancelled' },
        });
        if (updated.count !== 1) {
          throw checkoutError(
            409,
            'Order status changed; refresh and try again.',
          );
        }

        // The checked-in Supabase cancellation proposal restores reserved stock
        // for placed orders. Mirror that rule in this same transaction.
        const quantities = new Map();
        for (const item of current.items) {
          if (item.productId === null) continue;
          const key = item.productId.toString();
          quantities.set(key, (quantities.get(key) ?? 0) + item.quantity);
        }
        const productIds = [...quantities.keys()]
          .map((id) => BigInt(id))
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        for (const productId of productIds) {
          await transaction.$queryRaw`
            SELECT id FROM public.products WHERE id = ${productId} FOR UPDATE
          `;
          const restored = await transaction.product.updateMany({
            where: { id: productId },
            data: { stockQuantity: { increment: quantities.get(productId.toString()) } },
          });
          if (restored.count !== 1) {
            throw checkoutError(409, 'Order stock could not be restored. Cancellation was not completed.');
          }
        }

        await transaction.orderStatusHistory.create({
          data: {
            orderId,
            previousStatus: 'placed',
            newStatus: 'cancelled',
            actorUserId: userId,
            actorRole: req.user.role,
            reason: 'Customer cancelled the order.',
          },
        });

        return transaction.order.findUnique({
          where: { id: orderId },
          include: { items: { orderBy: { id: 'asc' } } },
        });
      });

      const paid = order.paymentStatus?.toLowerCase() === 'paid';
      return res.status(200).json({
        success: true,
        data: {
          orderId: order.id.toString(),
          status: order.status,
          paymentMethod: order.paymentMethod,
          paymentStatus: order.paymentStatus,
          totalAmount: order.totalAmount.toFixed(2),
          isGroupOrder: order.householdId !== null,
          isPurchaser: true,
          householdId: order.householdId?.toString() ?? null,
          householdName: order.householdName,
          createdAt: order.createdAt.toISOString(),
          deliveryAddressSnapshot: order.deliveryAddressSnapshot,
          items: order.items.map((item) => ({
            productId: item.productId?.toString() ?? '',
            productName: item.productName,
            quantity: item.quantity,
            unitPrice: item.unitPrice.toFixed(2),
          })),
          ...(paid
            ? {
                refund: {
                  status: 'not_processed',
                  message:
                    'Refund processing is separate and has not been initiated.',
                },
              }
            : {}),
        },
      });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({
          success: false,
          message: error.message,
        });
      }
      console.error('Order cancellation failed.', {
        name: error?.name ?? 'UnknownError',
        code: error?.code,
      });
      return res.status(500).json({
        success: false,
        message: 'Unable to cancel order.',
      });
    }
  }

  return { checkout, householdCheckout, listMine, cancel, getTracking };
}
