import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../config/database.js';
import { createRazorpayGateway } from './razorpay.gateway.js';
import { finalizeCapturedAttempt } from './razorpay.finalization.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_QUANTITY = 2147483647;
const MAX_ITEM_COUNT = 100;
const MAX_ORDER_TOTAL = new Prisma.Decimal('99999999.99');
const FREE_DELIVERY_THRESHOLD = new Prisma.Decimal('49.00');
const DELIVERY_FEE = new Prisma.Decimal('30.00');
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkoutError(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseProductId(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  try {
    const id = BigInt(value);
    return id <= MAX_BIGINT ? id : null;
  } catch {
    return null;
  }
}

function parseRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Checkout details must be a JSON object.' };
  }
  const allowed = new Set(['addressId', 'items', 'idempotencyKey', 'householdId']);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return { error: 'Checkout contains unsupported fields.' };
  }
  if (
    typeof body.addressId !== 'string' ||
    !body.addressId.trim() ||
    body.addressId.trim().length > 128
  ) {
    return { error: 'A valid addressId is required.' };
  }
  if (typeof body.idempotencyKey !== 'string' || !UUID_PATTERN.test(body.idempotencyKey)) {
    return { error: 'A valid UUID idempotencyKey is required.' };
  }
  let householdId = null;
  if (body.householdId !== undefined) {
    if (typeof body.householdId !== 'string' || !/^\d{1,19}$/.test(body.householdId)) {
      return { error: 'A valid householdId is required.' };
    }
    try {
      householdId = BigInt(body.householdId);
    } catch {
      return { error: 'A valid householdId is required.' };
    }
    if (householdId <= 0n || householdId > MAX_BIGINT || body.items !== undefined) {
      return { error: 'Group checkout uses its saved household basket; client items are not accepted.' };
    }
  } else if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_ITEM_COUNT) {
    return { error: `items must contain between 1 and ${MAX_ITEM_COUNT} entries.` };
  }

  const quantities = new Map();
  for (const item of (body.items ?? [])) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some((key) => key !== 'productId' && key !== 'quantity')
    ) {
      return { error: 'Each item must contain only productId and quantity.' };
    }
    const productId = parseProductId(item.productId);
    if (!productId) return { error: 'A product ID is invalid.' };
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > MAX_QUANTITY) {
      return { error: 'Each item quantity must be a positive integer.' };
    }
    const key = productId.toString();
    const next = (quantities.get(key) ?? 0) + item.quantity;
    if (!Number.isSafeInteger(next) || next > MAX_QUANTITY) {
      return { error: 'The total quantity for a product is invalid.' };
    }
    quantities.set(key, next);
  }
  return {
    addressId: body.addressId.trim(),
    idempotencyKey: body.idempotencyKey.toLowerCase(),
    quantities: householdId ? null : quantities,
    householdId,
  };
}

function parseVerificationRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Payment verification details must be a JSON object.' };
  }
  const allowed = new Set(['attemptId', 'razorpayOrderId', 'razorpayPaymentId', 'razorpaySignature']);
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return { error: 'Payment verification contains unsupported fields.' };
  }
  if (typeof body.attemptId !== 'string' || !UUID_PATTERN.test(body.attemptId)) {
    return { error: 'A valid attemptId is required.' };
  }
  for (const key of ['razorpayOrderId', 'razorpayPaymentId']) {
    if (typeof body[key] !== 'string' || !/^(order|pay)_[A-Za-z0-9]+$/.test(body[key])) {
      return { error: `A valid ${key} is required.` };
    }
  }
  if (typeof body.razorpaySignature !== 'string' || !/^[a-f0-9]{64}$/i.test(body.razorpaySignature)) {
    return { error: 'A valid Razorpay signature is required.' };
  }
  return {
    attemptId: body.attemptId.toLowerCase(),
    razorpayOrderId: body.razorpayOrderId,
    razorpayPaymentId: body.razorpayPaymentId,
    razorpaySignature: body.razorpaySignature.toLowerCase(),
  };
}

function orderResponse(order) {
  return {
    id: order.id.toString(),
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    totalAmount: order.totalAmount.toString(),
    createdAt: order.createdAt.toISOString(),
    isGroupOrder: order.householdId !== null,
    householdId: order.householdId?.toString() ?? null,
    householdName: order.householdName,
  };
}

function appendReconciliationEvent(attempt, type, paymentId = undefined) {
  const previous = Array.isArray(attempt.reconciliationData) ? attempt.reconciliationData : [];
  return [...previous, { type, ...(paymentId ? { paymentId } : {}), at: new Date().toISOString() }];
}

function attemptReceipt(attemptId) {
  // A stable unique receipt lets us recover an order if Razorpay created it
  // but the HTTP response was lost before its ID could be saved locally.
  return `pc_${attemptId.replaceAll('-', '')}`;
}

function normalizedSnapshotItems(items) {
  if (!Array.isArray(items)) return null;
  return new Map(items.map((item) => [String(item.product_id), Number(item.quantity)]));
}

function ensureSameRequest(attempt, parsed) {
  if (attempt.householdId !== parsed.householdId) {
    throw checkoutError(409, 'This idempotencyKey was already used for a different checkout.');
  }
  if (attempt.householdId) {
    if (attempt.addressSnapshot?.id !== parsed.addressId) {
      throw checkoutError(409, 'This idempotencyKey was already used for a different checkout.');
    }
    return;
  }
  const snapshot = normalizedSnapshotItems(attempt.itemsSnapshot);
  const savedAddressId = attempt.addressSnapshot?.id;
  if (
    !snapshot ||
    savedAddressId !== parsed.addressId ||
    snapshot.size !== parsed.quantities.size ||
    [...parsed.quantities].some(([id, quantity]) => snapshot.get(id) !== quantity)
  ) {
    throw checkoutError(409, 'This idempotencyKey was already used for a different checkout.');
  }
}

function completeAddress(address) {
  return ['tag', 'houseNo', 'area', 'recipientName', 'phoneNumber'].every(
    (field) => typeof address[field] === 'string' && address[field].trim().length > 0,
  ) && (address.landmark === undefined || typeof address.landmark === 'string');
}

function addressSnapshot(address) {
  return {
    id: address.id,
    tag: address.tag,
    house_no: address.houseNo,
    area: address.area,
    landmark: address.landmark,
    recipient_name: address.recipientName,
    phone_number: address.phoneNumber,
  };
}

function mapGatewayOrder(order, attempt, receipt) {
  if (
    !order ||
    typeof order.id !== 'string' ||
    !order.id ||
    order.receipt !== receipt ||
    order.currency !== 'INR' ||
    !Number.isSafeInteger(order.amount) ||
    BigInt(order.amount) !== attempt.amountPaise
  ) {
    throw checkoutError(502, 'Razorpay returned order details that did not match checkout.');
  }
  return order;
}

async function acquireIdempotencyLock(transaction, userId, idempotencyKey) {
  const lockKey = `${userId}:${idempotencyKey}`;
  while (true) {
    const [result] = await transaction.$queryRaw`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked
    `;
    if (result?.locked === true) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export function createRazorpayController(
  database = prisma,
  { gateway = createRazorpayGateway() } = {},
) {
  const CAPTURE_CLAIM_MS = 60_000;

  async function claimCapture(userId, attemptId, paymentId, reconciliationToken = null) {
    const token = randomUUID();
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const current = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!current) return { inactive: true };
      const [leases] = await transaction.$queryRaw`
        SELECT expires_at <= now() AS attempt_expired,
               reconciliation_claim_expires_at > now() AS reconciliation_active,
               capture_claim_expires_at > now() AS capture_active
        FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid
      `;
      if (current.razorpayPaymentId && current.razorpayPaymentId !== paymentId) {
        await transaction.razorpayCheckoutAttempt.update({
          where: { id: attemptId },
          data: { reconciliationData: appendReconciliationEvent(current, 'different_captured_payment', paymentId) },
        });
        return { conflict: true };
      }
      if (
        current.status !== 'reserved' ||
        (leases.attempt_expired && reconciliationToken !== current.reconciliationClaimToken)
      ) return { inactive: true };
      if (
        current.reconciliationClaimToken &&
        leases.reconciliation_active &&
        current.reconciliationClaimToken !== reconciliationToken
      ) return { busy: true };
      if (current.captureClaimToken && leases.capture_active) return { busy: true };
      await transaction.$executeRaw`
        UPDATE razorpay_checkout_attempts
        SET capture_claim_token = ${token}::uuid,
            capture_claim_expires_at = now() + (${CAPTURE_CLAIM_MS} * interval '1 millisecond')
        WHERE id = ${attemptId}::uuid
      `;
      return { token };
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function releaseCaptureClaim(attemptId, token) {
    if (!token) return;
    await database.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const current = await transaction.razorpayCheckoutAttempt.findUnique({ where: { id: attemptId } });
      if (current?.captureClaimToken !== token) return;
      await transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: { captureClaimToken: null, captureClaimExpiresAt: null },
      });
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function claimGatewayOrder(userId, attemptId) {
    const token = randomUUID();
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const attempt = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!attempt || attempt.status !== 'reserved') throw checkoutError(409, 'This payment attempt is no longer active.');
      const [leases] = await transaction.$queryRaw`
        SELECT expires_at <= now() AS attempt_expired,
               reconciliation_claim_expires_at > now() AS reconciliation_active,
               gateway_order_claim_expires_at > now() AS gateway_order_active
        FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid
      `;
      if (leases.attempt_expired) {
        throw checkoutError(409, 'This payment attempt has expired and is retained for payment reconciliation.');
      }
      if (attempt.razorpayOrderId) return { attempt, orderId: attempt.razorpayOrderId };
      if (attempt.reconciliationClaimToken && leases.reconciliation_active) return { busy: true };
      if (attempt.gatewayOrderClaimToken && leases.gateway_order_active) return { busy: true };
      const recoveringAmbiguousCreate = Boolean(attempt.gatewayOrderCreationStartedAt);
      await transaction.$executeRaw`
        UPDATE razorpay_checkout_attempts
        SET gateway_order_claim_token = ${token}::uuid,
            gateway_order_claim_expires_at = now() + interval '60 seconds',
            gateway_order_creation_started_at = COALESCE(gateway_order_creation_started_at, now())
        WHERE id = ${attemptId}::uuid
      `;
      return { attempt, token, recoveringAmbiguousCreate };
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function saveGatewayOrder(userId, attemptId, token, orderId) {
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const current = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!current) throw checkoutError(404, 'Payment attempt not found.');
      if (current.razorpayOrderId) {
        if (current.razorpayOrderId !== orderId) throw checkoutError(409, 'A different gateway order is already linked to this attempt.');
        return current;
      }
      if (current.gatewayOrderClaimToken !== token) {
        await transaction.razorpayCheckoutAttempt.update({
          where: { id: attemptId },
          data: { reconciliationData: appendReconciliationEvent(current, 'gateway_order_claim_lost') },
        });
        return { conflict: true };
      }
      return transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          razorpayOrderId: orderId,
          gatewayOrderClaimToken: null,
          gatewayOrderClaimExpiresAt: null,
        },
      });
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function recordGatewayOrderAmbiguity(userId, attemptId, token, outcome) {
    await database.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const current = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!current || current.gatewayOrderClaimToken !== token) return;
      const exponent = Math.min(Number(current.reconciliationAttempts ?? 0), 8);
      const delayMs = Math.min(6 * 60 * 60 * 1000, 60_000 * (2 ** exponent));
      await transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          reconciliationData: appendReconciliationEvent(current, outcome),
          reconciliationOutcome: outcome,
          reconciliationAttempts: { increment: 1 },
        },
      });
      await transaction.$executeRaw`
        UPDATE razorpay_checkout_attempts
        SET reconciliation_last_checked_at = now(),
            reconciliation_next_at = now() + (${delayMs} * interval '1 millisecond')
        WHERE id = ${attemptId}::uuid
      `;
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function prepareAttempt(userId, parsed) {
    return database.$transaction(async (transaction) => {
      // Lock before lookup/creation, not just on the unique insert. This makes
      // duplicate requests serialize before reserving stock.
      await acquireIdempotencyLock(transaction, userId, parsed.idempotencyKey);
      const existing = await transaction.razorpayCheckoutAttempt.findUnique({
        where: {
          userId_idempotencyKey: {
            userId,
            idempotencyKey: parsed.idempotencyKey,
          },
        },
      });
      if (existing) {
        ensureSameRequest(existing, parsed);
        if (existing.householdId) {
          const membership = await transaction.householdMember.findUnique({
            where: { householdId_userId: { householdId: existing.householdId, userId } },
            select: { householdId: true },
          });
          if (!membership) throw checkoutError(404, 'Household not found for this account.');
        }
        if (existing.status !== 'reserved') {
          throw checkoutError(409, 'This payment attempt is no longer active.');
        }
        const [expiry] = await transaction.$queryRaw`
          SELECT expires_at <= now() AS expired
          FROM razorpay_checkout_attempts WHERE id = ${existing.id}::uuid
        `;
        if (expiry.expired) {
          throw checkoutError(409, 'This payment attempt has expired and is retained for payment reconciliation.');
        }
        return existing;
      }

      const address = await transaction.customerAddress.findUnique({
        where: { userId_id: { userId, id: parsed.addressId } },
      });
      if (!address) throw checkoutError(404, 'Delivery address not found.');
      if (!completeAddress(address)) throw checkoutError(422, 'The selected address is incomplete.');

      let household = null;
      let quantities = parsed.quantities;
      let basketRowsByProduct = null;
      if (parsed.householdId) {
        const householdRows = await transaction.$queryRaw`
          SELECT id, name FROM public.households WHERE id = ${parsed.householdId} FOR UPDATE
        `;
        household = householdRows[0] ?? null;
        if (!household) throw checkoutError(404, 'Household not found for this account.');
        const membership = await transaction.householdMember.findUnique({
          where: { householdId_userId: { householdId: parsed.householdId, userId } },
          select: { householdId: true },
        });
        if (!membership) throw checkoutError(404, 'Household not found for this account.');

        const outstanding = await transaction.razorpayCheckoutAttempt.findFirst({
          where: { householdId: parsed.householdId, status: 'reserved' },
          select: { id: true },
        });
        if (outstanding) {
          throw checkoutError(409, 'This household already has a payment attempt awaiting confirmation or reconciliation.');
        }

        const basket = await transaction.sharedBasketItem.findMany({
          where: { householdId: parsed.householdId },
          orderBy: { productId: 'asc' },
          select: { id: true, productId: true, quantity: true },
        });
        if (basket.length === 0) throw checkoutError(422, 'The household basket is empty.');
        if (basket.length > MAX_ITEM_COUNT) throw checkoutError(422, 'The household basket has too many items.');
        quantities = new Map();
        basketRowsByProduct = new Map();
        for (const item of basket) {
          if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > MAX_QUANTITY) {
            throw checkoutError(422, 'A household basket quantity is invalid.');
          }
          quantities.set(item.productId.toString(), item.quantity);
          basketRowsByProduct.set(item.productId.toString(), item);
        }
      }

      const productIds = [...quantities.keys()].map((id) => BigInt(id)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      // Lock product rows in deterministic order so price, availability, and
      // stock remain consistent while the reservation snapshot is calculated.
      const products = await transaction.$queryRaw(Prisma.sql`
        SELECT id, name, price, stock_quantity, max_purchase_quantity, is_available, category_id
        FROM products
        WHERE id IN (${Prisma.join(productIds)})
        ORDER BY id
        FOR UPDATE
      `);
      const productsById = new Map(products.map((product) => [product.id.toString(), product]));
      if (productsById.size !== productIds.length) throw checkoutError(404, 'One or more products were not found.');

      const categoryIds = [...new Set(products.map((product) => product.category_id?.toString()).filter(Boolean))]
        .map((id) => BigInt(id))
        .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      for (const categoryId of categoryIds) {
        await transaction.$queryRaw`SELECT id FROM public.categories WHERE id = ${categoryId} FOR SHARE`;
      }
      const categories = categoryIds.length === 0 ? [] : await transaction.category.findMany({
        where: { id: { in: categoryIds } },
        select: { id: true, isActive: true },
      });
      const categoriesById = new Map(categories.map((category) => [category.id.toString(), category]));
      const itemSnapshot = [];
      let subtotal = new Prisma.Decimal('0.00');
      for (const [productId, quantity] of quantities) {
        const product = productsById.get(productId);
        const category = product?.category_id ? categoriesById.get(product.category_id.toString()) : null;
        if (!product || !product.is_available || (product.category_id && !category?.isActive)) {
          throw checkoutError(409, 'One or more products are unavailable.');
        }
        if (!Number.isSafeInteger(product.stock_quantity) || product.stock_quantity < quantity) {
          throw checkoutError(409, `Insufficient stock for ${product.name}.`);
        }
        if (product.max_purchase_quantity !== null && product.max_purchase_quantity !== undefined && quantity > product.max_purchase_quantity) {
          throw checkoutError(422, `Quantity for ${product.name} exceeds the per-order purchase limit.`);
        }
        const price = new Prisma.Decimal(product.price.toString());
        if (price.lessThan(0)) throw checkoutError(409, 'One or more products have invalid pricing.');
        subtotal = subtotal.plus(price.mul(quantity));
        itemSnapshot.push({
          product_id: productId,
          product_name: product.name,
          quantity,
          unit_price: price.toFixed(2),
          ...(basketRowsByProduct ? {
            shared_basket_item_id: basketRowsByProduct.get(productId).id.toString(),
          } : {}),
        });
      }

      const deliveryFee = subtotal.lessThan(FREE_DELIVERY_THRESHOLD)
        ? DELIVERY_FEE
        : new Prisma.Decimal('0.00');
      const totalAmount = subtotal.plus(deliveryFee);
      if (totalAmount.greaterThan(MAX_ORDER_TOTAL)) {
        throw checkoutError(422, 'The order total exceeds the supported limit.');
      }
      const amountPaiseDecimal = totalAmount.mul(100);
      const amountPaise = BigInt(amountPaiseDecimal.toFixed(0));
      if (amountPaise < 100n || amountPaise > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw checkoutError(422, 'The checkout amount is outside Razorpay limits.');
      }

      for (const [productId, quantity] of quantities) {
        const updated = await transaction.product.updateMany({
          where: { id: BigInt(productId), isAvailable: true, stockQuantity: { gte: quantity } },
          data: { stockQuantity: { decrement: quantity } },
        });
        if (updated.count !== 1) throw checkoutError(409, 'Stock changed during checkout. Please try again.');
      }

      return transaction.razorpayCheckoutAttempt.create({
        data: {
          userId,
          idempotencyKey: parsed.idempotencyKey,
          itemsSnapshot: itemSnapshot,
          addressSnapshot: addressSnapshot(address),
          totalAmount,
          amountPaise,
          status: 'reserved',
          householdId: parsed.householdId,
          householdName: household?.name ?? null,
        },
      });
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function ensureGatewayOrder(userId, attemptId) {
    const deadline = Date.now() + 35_000;
    let claim;
    while (true) {
      claim = await claimGatewayOrder(userId, attemptId);
      if (!claim.busy) break;
      if (Date.now() >= deadline) {
        throw checkoutError(409, 'Gateway order creation is still processing. Retry with the same idempotencyKey.');
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    if (claim.orderId) return { attempt: claim.attempt, orderId: claim.orderId };

    const { attempt, token, recoveringAmbiguousCreate } = claim;
    const receipt = attemptReceipt(attempt.id);
    let order;
    try {
      order = await gateway.findOrderByReceipt(receipt);
    } catch {
      // Keep the claim until expiry: a prior request may have created an
      // order whose receipt lookup is temporarily unavailable.
      await recordGatewayOrderAmbiguity(userId, attempt.id, token, 'gateway_order_receipt_lookup_failed');
      throw checkoutError(502, 'Payment order lookup is uncertain. Retry with the same idempotencyKey.');
    }
    if (!order) {
      if (recoveringAmbiguousCreate) {
        await recordGatewayOrderAmbiguity(userId, attempt.id, token, 'gateway_order_receipt_not_found_after_expired_claim');
        throw checkoutError(502, 'The prior Razorpay order is still ambiguous. The reservation is retained; retry after receipt recovery.');
      }
      try {
        order = await gateway.createOrder({
          receipt,
          amountPaise: Number(attempt.amountPaise),
          attemptId: attempt.id,
        });
      } catch {
        try {
          order = await gateway.findOrderByReceipt(receipt);
        } catch {
          await recordGatewayOrderAmbiguity(userId, attempt.id, token, 'gateway_order_creation_ambiguous');
          throw checkoutError(502, 'Payment order creation is pending gateway confirmation. Retry with the same idempotencyKey.');
        }
        if (!order) {
          // A status class alone does not prove that no order was created:
          // duplicate/concurrent responses and delayed receipt visibility are
          // ambiguous. Keep the claim until deterministic receipt recovery.
          await recordGatewayOrderAmbiguity(userId, attempt.id, token, 'gateway_order_creation_ambiguous');
          throw checkoutError(502, 'Payment order creation could not be confirmed. The reservation is retained; retry with the same idempotencyKey.');
        }
      }
    }

    order = mapGatewayOrder(order, attempt, receipt);
    const updated = await saveGatewayOrder(userId, attempt.id, token, order.id);
    if (updated.conflict) throw checkoutError(409, 'Gateway order recovery is pending; retry with the same idempotencyKey.');
    return { attempt: updated, orderId: order.id };
  }

  async function createOrder(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated customer.' });
    }
    const parsed = parseRequest(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });

    try {
      gateway.assertConfigured?.();
      const attempt = await prepareAttempt(userId, parsed);
      const ready = await ensureGatewayOrder(userId, attempt.id);
      return res.status(201).json({
        success: true,
        data: {
          attemptId: ready.attempt.id,
          razorpayOrderId: ready.orderId,
          keyId: gateway.keyId,
          amountPaise: ready.attempt.amountPaise.toString(),
          currency: 'INR',
          isGroupOrder: ready.attempt.householdId !== null,
          householdId: ready.attempt.householdId?.toString() ?? null,
          householdName: ready.attempt.householdName,
        },
      });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      if (error?.code === 'configuration') {
        return res.status(503).json({
          success: false,
          message: 'Payment service is not configured.',
        });
      }
      // Do not log request bodies, headers, tokens, raw gateway responses, or secrets.
      console.error('Razorpay checkout creation failed.', {
        name: error?.name,
        code: error?.code,
      });
      return res.status(500).json({
        success: false,
        message: 'Unable to start payment. The checkout reservation is retained; retry with the same idempotencyKey.',
      });
    }
  }

  async function verifyPayment(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated customer.' });
    }
    const parsed = parseVerificationRequest(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });

    try {
      gateway.assertConfigured?.();
      const attempt = await database.razorpayCheckoutAttempt.findFirst({
        where: { id: parsed.attemptId, userId },
      });
      if (!attempt) return res.status(404).json({ success: false, message: 'Payment attempt not found.' });
      if (attempt.razorpayOrderId !== parsed.razorpayOrderId) {
        return res.status(400).json({ success: false, message: 'Payment order does not match this checkout.' });
      }
      if (!gateway.verifyPaymentSignature?.(
        attempt.razorpayOrderId,
        parsed.razorpayPaymentId,
        parsed.razorpaySignature,
      )) {
        return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
      }

      let payment;
      try {
        payment = await gateway.fetchPayment(parsed.razorpayPaymentId);
      } catch {
        try {
          await recordReconciliationEvent(database, attempt.id, userId, 'payment_status_unknown', parsed.razorpayPaymentId);
        } catch { /* the attempt snapshots remain available for reconciliation */ }
        return res.status(502).json({ success: false, message: 'Payment status could not be confirmed. Retry verification.' });
      }
      const paymentMatchesAttempt = (value) => {
        const amount = typeof value?.amount === 'number' && Number.isSafeInteger(value.amount)
          ? BigInt(value.amount)
          : (typeof value?.amount === 'string' && /^\d+$/.test(value.amount) ? BigInt(value.amount) : null);
        return value?.id === parsed.razorpayPaymentId &&
          value?.order_id === attempt.razorpayOrderId &&
          amount === attempt.amountPaise &&
          value?.currency === 'INR';
      };
      if (!paymentMatchesAttempt(payment)) {
        return res.status(400).json({ success: false, message: 'Payment details do not match the checkout.' });
      }

      const isExpired = await isAttemptExpired(attempt.id);
      if (payment.status === 'authorized') {
        if (isExpired || attempt.status !== 'reserved') {
          await recordReconciliationEvent(database, attempt.id, userId, 'expired_authorized_payment', parsed.razorpayPaymentId);
          return res.status(409).json({ success: false, message: 'Payment is authorized but this checkout is expired or inactive; it was not captured.' });
        }
        const claim = await claimCapture(userId, attempt.id, parsed.razorpayPaymentId);
        if (claim.busy) {
          return res.status(409).json({ success: false, message: 'Payment capture is already being verified. Retry shortly.' });
        }
        if (claim.conflict || claim.inactive) {
          return res.status(409).json({ success: false, message: 'This payment attempt is inactive or associated with another payment.' });
        }

        try {
          // Refresh after acquiring the durable lease. Another request may
          // have captured between the first lookup and this claim.
          payment = await gateway.fetchPayment(parsed.razorpayPaymentId);
        } catch {
          await recordReconciliationEvent(database, attempt.id, userId, 'capture_status_unknown', parsed.razorpayPaymentId);
          return res.status(502).json({ success: false, message: 'Capture status is uncertain. Retry verification; the reservation is retained.' });
        }
        if (!paymentMatchesAttempt(payment)) {
          await releaseCaptureClaim(attempt.id, claim.token);
          return res.status(400).json({ success: false, message: 'Captured payment details do not match the checkout.' });
        }
        if (payment.status === 'authorized') {
          try {
            await gateway.capturePayment(parsed.razorpayPaymentId, {
              amountPaise: Number(attempt.amountPaise),
              currency: 'INR',
            });
          } catch {
            // The request may have reached Razorpay. Confirm state below.
          }
          try {
            payment = await gateway.fetchPayment(parsed.razorpayPaymentId);
          } catch {
            await recordReconciliationEvent(database, attempt.id, userId, 'capture_status_unknown', parsed.razorpayPaymentId);
            return res.status(502).json({ success: false, message: 'Capture status is uncertain. Retry verification; the reservation is retained.' });
          }
          if (!paymentMatchesAttempt(payment)) {
            await releaseCaptureClaim(attempt.id, claim.token);
            return res.status(400).json({ success: false, message: 'Captured payment details do not match the checkout.' });
          }
        }
        if (payment.status !== 'captured') {
          await releaseCaptureClaim(attempt.id, claim.token);
          return res.status(409).json({ success: false, message: 'Payment capture is not confirmed yet. Retry verification.' });
        }
        await releaseCaptureClaim(attempt.id, claim.token);
      } else if (payment.status !== 'captured') {
        return res.status(409).json({ success: false, message: 'Payment has not been captured.' });
      }

      const result = await finalizeCapturedAttempt(database, {
        attemptId: attempt.id,
        userId,
        payment,
      });
      if (result.kind === 'completed') {
        return res.status(200).json({ success: true, data: { order: orderResponse(result.order), attemptId: attempt.id } });
      }
      if (result.kind === 'missing') return res.status(404).json({ success: false, message: 'Payment attempt not found.' });
      if (result.kind === 'mismatch') return res.status(400).json({ success: false, message: 'Payment details do not match the checkout.' });
      return res.status(409).json({ success: false, message: 'Payment was captured but this attempt requires reconciliation.' });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      if (error?.code === 'configuration') {
        return res.status(503).json({ success: false, message: 'Payment service is not configured.' });
      }
      console.error('Razorpay payment verification failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to verify payment. Retry verification.' });
    }
  }

  async function cancelAttempt(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated customer.' });
    }
    const attemptId = req.params.attemptId;
    if (typeof attemptId !== 'string' || !UUID_PATTERN.test(attemptId)) {
      return res.status(400).json({ success: false, message: 'A valid checkout attempt ID is required.' });
    }

    try {
      gateway.assertConfigured?.();
      const claim = await claimReconciliation(userId, attemptId);
      if (claim.kind === 'missing') return res.status(404).json({ success: false, message: 'Checkout attempt not found.' });
      if (claim.kind === 'completed') return res.status(409).json({ success: false, message: 'A completed checkout cannot be cancelled.' });
      if (claim.kind === 'released') return res.status(200).json({ success: true, data: { attemptId, status: 'released', alreadyReleased: true } });
      if (claim.kind === 'busy') return res.status(409).json({ success: false, message: 'Checkout status is being checked. Retry shortly.' });
      if (claim.kind !== 'claimed') return res.status(409).json({ success: false, message: 'Checkout attempt is not cancellable.' });

      const attempt = await database.razorpayCheckoutAttempt.findUnique({ where: { id: attemptId } });
      const state = await gatewayState(attempt);
      if (state.kind === 'unknown') {
        await recordClaimResult(attemptId, claim.token, {
          outcome: state.reason,
          event: `cancel_${state.reason}`,
          nextAt: retryAt(attempt),
        });
        return res.status(502).json({ success: false, message: 'Payment state is uncertain. The reservation was retained; retry later.' });
      }
      if (state.kind === 'no_order') {
        const released = await restoreReservedStock(attemptId, claim.token, 'customer_cancelled_confirmed_unpaid');
        if (released.kind === 'released') {
          return res.status(200).json({ success: true, data: { attemptId, status: 'released', cancelled: true } });
        }
        if (released.kind === 'completed') return res.status(409).json({ success: false, message: 'The checkout completed while cancellation was being processed.' });
        return res.status(409).json({ success: false, message: 'Checkout state changed; refresh and retry.' });
      }

      const result = await resolvePaymentState(state.attempt ?? attempt, state, { mode: 'cancel', claimToken: claim.token });
      if (result.kind === 'finalized') {
        return res.status(200).json({ success: true, data: { attemptId, status: 'completed', cancelled: false, orderId: result.orderId } });
      }
      if (result.kind === 'released') {
        return res.status(200).json({ success: true, data: { attemptId, status: 'released', cancelled: true } });
      }
      return res.status(['pending', 'manual_review'].includes(result.kind) ? 409 : 502).json({
        success: false,
        message: result.kind === 'pending'
          ? 'Payment is authorized or otherwise still pending. The reservation was retained.'
          : result.kind === 'manual_review'
            ? 'This Razorpay order may still accept payment. The reservation was retained for reconciliation.'
            : 'Payment state requires reconciliation. The reservation was retained.',
      });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      console.error('Razorpay checkout cancellation failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to cancel checkout safely. The reservation was retained.' });
    }
  }

  async function getAttemptStatus(req, res) {
    const userId = req.user?.id;
    if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated customer.' });
    }
    const attemptId = req.params.attemptId;
    if (typeof attemptId !== 'string' || !UUID_PATTERN.test(attemptId)) {
      return res.status(400).json({ success: false, message: 'A valid checkout attempt ID is required.' });
    }

    try {
      const attempt = await database.razorpayCheckoutAttempt.findFirst({
        where: { id: attemptId.toLowerCase(), userId },
        select: {
          id: true,
          status: true,
          razorpayOrderId: true,
          amountPaise: true,
          expiresAt: true,
          reconciliationOutcome: true,
          reconciliationNextAt: true,
          order: {
            select: {
              id: true,
              status: true,
              paymentMethod: true,
              paymentStatus: true,
              totalAmount: true,
              createdAt: true,
              householdId: true,
              householdName: true,
              items: { select: { quantity: true } },
            },
          },
        },
      });
      if (!attempt) return res.status(404).json({ success: false, message: 'Payment attempt not found.' });

      const terminalReleasedOutcomes = new Set([
        'customer_cancelled_confirmed_unpaid',
        'expired_no_gateway_order',
      ]);
      const terminal = attempt.status === 'completed' ||
        (attempt.status === 'released' && terminalReleasedOutcomes.has(attempt.reconciliationOutcome));

      return res.status(200).json({
        success: true,
        data: {
          attemptId: attempt.id,
          status: attempt.status,
          razorpayOrderId: attempt.razorpayOrderId,
          amountPaise: attempt.amountPaise.toString(),
          currency: 'INR',
          keyId: attempt.status === 'reserved' && attempt.razorpayOrderId ? gateway.keyId ?? null : null,
          expiresAt: attempt.expiresAt.toISOString(),
          reconciliationOutcome: attempt.reconciliationOutcome,
          reconciliationNextAt: attempt.reconciliationNextAt?.toISOString() ?? null,
          terminal,
          canResume: attempt.status === 'reserved' && Boolean(attempt.razorpayOrderId) && attempt.expiresAt > new Date(),
          order: attempt.order ? {
            ...orderResponse(attempt.order),
            itemCount: attempt.order.items.reduce((sum, item) => sum + item.quantity, 0),
          } : null,
        },
      });
    } catch (error) {
      console.error('Razorpay checkout status lookup failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to retrieve checkout status.' });
    }
  }

  async function resolvePaymentState(attempt, state, { mode, claimToken, reconciliationToken = claimToken }) {
    const payments = [...new Map(state.payments.map((payment) => [payment.id, payment])).values()];
    const captured = payments.filter((payment) => payment.status === 'captured');
    const authorized = payments.filter((payment) => payment.status === 'authorized');
    const unknownPayments = payments.filter((payment) => !['captured', 'authorized', 'failed', 'cancelled'].includes(payment.status));

    if (state.order.status === 'paid' && captured.length === 0) {
      await recordClaimResult(attempt.id, claimToken, {
        outcome: 'paid_order_without_confirmed_capture',
        event: 'gateway_paid_order_without_captured_payment',
        nextAt: retryAt(attempt),
      });
      return { kind: 'unknown' };
    }
    if (captured.length > 1 || (captured.length && authorized.length) || unknownPayments.length) {
      const reason = captured.length > 1 ? 'multiple_captured_payments' : 'conflicting_payment_states';
      for (const payment of [...captured, ...authorized, ...unknownPayments]) {
        await recordReconciliationEvent(database, attempt.id, attempt.userId, reason, payment.id, {
          outcome: reason,
          nextAt: null,
        });
      }
      await releaseReconciliationClaim(attempt.id, claimToken, reason);
      return { kind: 'conflict' };
    }
    if (captured.length === 1) {
      const payment = captured[0];
      if (!validPaymentForAttempt(attempt, payment)) {
        await recordClaimResult(attempt.id, claimToken, {
          outcome: 'captured_payment_mismatch',
          event: 'captured_payment_mismatch',
          paymentId: payment.id,
          nextAt: null,
        });
        return { kind: 'conflict' };
      }
      if (attempt.status === 'released') {
        await recordClaimResult(attempt.id, claimToken, {
          outcome: 'late_captured_payment_after_release',
          event: 'late_captured_payment_after_release',
          paymentId: payment.id,
          nextAt: null,
        });
        return { kind: 'conflict' };
      }
      const result = await finalizeCapturedAttempt(database, {
        attemptId: attempt.id,
        userId: attempt.userId,
        payment,
      });
      if (result.kind === 'completed') return { kind: 'finalized', orderId: result.order.id.toString() };
      await releaseReconciliationClaim(attempt.id, claimToken, `captured_payment_${result.kind}`);
      return { kind: 'conflict' };
    }
    if (authorized.length > 1) {
      await recordClaimResult(attempt.id, claimToken, {
        outcome: 'multiple_authorized_payments',
        event: 'multiple_authorized_payments',
        paymentId: authorized[0].id,
        nextAt: null,
      });
      return { kind: 'conflict' };
    }
    if (authorized.length === 1) {
      if (mode === 'cancel' || attempt.status === 'released') {
        await recordClaimResult(attempt.id, claimToken, {
          outcome: attempt.status === 'released' ? 'late_authorized_payment_after_release' : 'authorized_payment_pending',
          event: attempt.status === 'released' ? 'late_authorized_payment_after_release' : 'cancel_authorized_payment_pending',
          paymentId: authorized[0].id,
          nextAt: attempt.status === 'released' ? null : retryAt(attempt),
        });
        return { kind: attempt.status === 'released' ? 'conflict' : 'pending' };
      }
      if (mode === 'reconcile' && !(await isAttemptExpired(attempt.id))) {
        await recordClaimResult(attempt.id, claimToken, {
          outcome: 'authorization_waiting_for_expiry',
          event: 'authorization_waiting_for_expiry',
          paymentId: authorized[0].id,
          nextAt: attempt.expiresAt,
        });
        return { kind: 'pending' };
      }
      return captureAndFinalizeAuthorized(attempt, authorized[0], claimToken, reconciliationToken);
    }

    const terminalFailures = payments.length > 0 && payments.every((payment) => ['failed', 'cancelled'].includes(payment.status));
    if (payments.length === 0 || terminalFailures) {
      // Razorpay has no documented operation that permanently closes an
      // unpaid order. A payment may arrive after this list was fetched, so an
      // empty list or terminal prior attempts are not safe grounds to release.
      const outcome = payments.length === 0
        ? 'manual_review_gateway_order_still_payable'
        : 'manual_review_gateway_order_has_only_failed_payments';
      await recordClaimResult(attempt.id, claimToken, {
        outcome,
        event: outcome,
        nextAt: retryAt(attempt),
      });
      return { kind: 'manual_review' };
    }
    await recordClaimResult(attempt.id, claimToken, {
      outcome: 'payment_status_pending_or_unknown',
      event: 'payment_status_pending_or_unknown',
      nextAt: retryAt(attempt),
    });
    return { kind: 'pending' };
  }

  async function captureAndFinalizeAuthorized(attempt, listedPayment, reconciliationToken, reconcileToken) {
    const claim = await claimCapture(attempt.userId, attempt.id, listedPayment.id, reconcileToken);
    if (!claim.token) {
      await recordClaimResult(attempt.id, reconciliationToken, {
        outcome: 'capture_claim_busy', event: 'capture_claim_busy', paymentId: listedPayment.id, nextAt: retryAt(attempt),
      });
      return { kind: 'pending' };
    }
    let payment;
    try {
      payment = await gateway.fetchPayment(listedPayment.id);
    } catch {
      await recordClaimResult(attempt.id, reconciliationToken, {
        outcome: 'authorized_payment_lookup_failed', event: 'authorized_payment_lookup_failed', paymentId: listedPayment.id, nextAt: retryAt(attempt),
      });
      return { kind: 'pending' };
    }
    if (!validPaymentForAttempt(attempt, payment)) {
      await releaseCaptureClaim(attempt.id, claim.token);
      await recordClaimResult(attempt.id, reconciliationToken, {
        outcome: 'authorized_payment_mismatch', event: 'authorized_payment_mismatch', paymentId: listedPayment.id, nextAt: null,
      });
      return { kind: 'conflict' };
    }
    if (payment.status === 'authorized') {
      try {
        await gateway.capturePayment(payment.id, { amountPaise: Number(attempt.amountPaise), currency: 'INR' });
      } catch { /* capture may have succeeded; confirm by fetching */ }
      try {
        payment = await gateway.fetchPayment(payment.id);
      } catch {
        await recordClaimResult(attempt.id, reconciliationToken, {
          outcome: 'capture_status_unknown', event: 'capture_status_unknown', paymentId: listedPayment.id, nextAt: retryAt(attempt),
        });
        return { kind: 'pending' };
      }
    }
    if (payment.status !== 'captured' || !validPaymentForAttempt(attempt, payment)) {
      await releaseCaptureClaim(attempt.id, claim.token);
      await recordClaimResult(attempt.id, reconciliationToken, {
        outcome: 'capture_not_confirmed', event: 'capture_not_confirmed', paymentId: listedPayment.id, nextAt: retryAt(attempt),
      });
      return { kind: 'pending' };
    }
    await releaseCaptureClaim(attempt.id, claim.token);
    const result = await finalizeCapturedAttempt(database, { attemptId: attempt.id, userId: attempt.userId, payment });
    return result.kind === 'completed'
      ? { kind: 'finalized', orderId: result.order.id.toString() }
      : { kind: 'conflict' };
  }

  async function releaseReconciliationClaim(attemptId, token, outcome) {
    return recordClaimResult(attemptId, token, { outcome, event: outcome, nextAt: null });
  }

  async function claimExpiredBatch(limit) {
    return database.$transaction(async (transaction) => transaction.$queryRaw`
      WITH due AS (
        SELECT id
        FROM razorpay_checkout_attempts
        WHERE status IN ('reserved', 'released')
          AND ((status = 'reserved' AND expires_at <= now() AND (reconciliation_next_at IS NULL OR reconciliation_next_at <= now())) OR reconciliation_next_at <= now())
          AND (reconciliation_claim_expires_at IS NULL OR reconciliation_claim_expires_at <= now())
          AND (capture_claim_expires_at IS NULL OR capture_claim_expires_at <= now())
          AND (gateway_order_claim_expires_at IS NULL OR gateway_order_claim_expires_at <= now())
        ORDER BY COALESCE(reconciliation_next_at, expires_at), created_at
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE razorpay_checkout_attempts AS attempt
      SET reconciliation_claim_token = gen_random_uuid(),
          reconciliation_claim_expires_at = now() + interval '5 minutes',
          reconciliation_attempts = attempt.reconciliation_attempts + 1,
          reconciliation_last_checked_at = now(),
          reconciliation_outcome = 'checking'
      FROM due
      WHERE attempt.id = due.id
      RETURNING attempt.id, attempt.user_id, attempt.reconciliation_claim_token
    `, { maxWait: 10_000, timeout: 15_000 });
  }

  async function reconcileExpiredAttempts({ limit = 25 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Worker batch limit must be between 1 and 100.');
    gateway.assertConfigured?.();
    const claims = await claimExpiredBatch(limit);
    const summary = { checked: claims.length, finalized: 0, released: 0, waiting: 0, conflicts: 0 };
    for (const claim of claims) {
      const attempt = await database.razorpayCheckoutAttempt.findUnique({ where: { id: claim.id } });
      if (!attempt || attempt.reconciliationClaimToken !== claim.reconciliation_claim_token) {
        summary.waiting += 1;
        continue;
      }
      try {
        const state = await gatewayState(attempt);
        if (state.kind === 'unknown') {
          await recordClaimResult(attempt.id, claim.reconciliation_claim_token, {
            outcome: state.reason,
            event: state.reason,
            nextAt: retryAt(attempt),
          });
          summary.waiting += 1;
          continue;
        }
        if (state.kind === 'no_order') {
          if (attempt.status === 'released') {
            await recordClaimResult(attempt.id, claim.reconciliation_claim_token, { outcome: 'released_no_gateway_order' });
            summary.released += 1;
          } else {
            const result = await restoreReservedStock(attempt.id, claim.reconciliation_claim_token, 'expired_no_gateway_order');
            if (result.kind === 'released') summary.released += 1;
            else summary.waiting += 1;
          }
          continue;
        }
        const outcome = await resolvePaymentState(state.attempt ?? attempt, state, {
          mode: 'reconcile',
          claimToken: claim.reconciliation_claim_token,
          reconciliationToken: claim.reconciliation_claim_token,
        });
        if (outcome.kind === 'finalized') summary.finalized += 1;
        else if (outcome.kind === 'released') summary.released += 1;
        else if (outcome.kind === 'conflict') summary.conflicts += 1;
        else summary.waiting += 1;
      } catch (error) {
        try {
          await recordClaimResult(attempt.id, claim.reconciliation_claim_token, {
            outcome: 'worker_error', event: 'worker_error', nextAt: retryAt(attempt),
          });
        } catch { /* lease expiration makes the attempt retryable after a crash */ }
        console.error('Razorpay reconciliation attempt failed.', { name: error?.name, code: error?.code });
        summary.waiting += 1;
      }
    }
    return summary;
  }

  async function recordReconciliationEvent(db, attemptId, userId, type, paymentId, details = {}) {
    return db.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE
      `;
      const current = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!current) return;
      await transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          reconciliationData: appendReconciliationEvent(current, type, paymentId),
          reconciliationLastCheckedAt: new Date(),
          ...(details.outcome !== undefined ? { reconciliationOutcome: details.outcome } : {}),
          ...(details.nextAt !== undefined ? { reconciliationNextAt: details.nextAt } : {}),
        },
      });
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function claimReconciliation(userId, attemptId) {
    const token = randomUUID();
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
      const attempt = await transaction.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!attempt) return { kind: 'missing' };
      if (attempt.status === 'completed') return { kind: 'completed', attempt };
      if (attempt.status === 'released') return { kind: 'released', attempt };
      if (attempt.status !== 'reserved') return { kind: 'inactive', attempt };
      const [leases] = await transaction.$queryRaw`
        SELECT capture_claim_expires_at > now() AS capture_active,
               gateway_order_claim_expires_at > now() AS gateway_order_active,
               reconciliation_claim_expires_at > now() AS reconciliation_active
        FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid
      `;
      if (attempt.captureClaimToken && leases.capture_active) return { kind: 'busy' };
      if (attempt.gatewayOrderClaimToken && leases.gateway_order_active) return { kind: 'busy' };
      if (attempt.reconciliationClaimToken && leases.reconciliation_active) return { kind: 'busy' };
      await transaction.$executeRaw`
        UPDATE razorpay_checkout_attempts
        SET reconciliation_claim_token = ${token}::uuid,
            reconciliation_claim_expires_at = now() + interval '2 minutes',
            reconciliation_outcome = 'checking'
        WHERE id = ${attemptId}::uuid
      `;
      return { kind: 'claimed', token, attempt };
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function recordClaimResult(attemptId, token, { outcome, event, paymentId, nextAt = null }) {
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
      const current = await transaction.razorpayCheckoutAttempt.findUnique({ where: { id: attemptId } });
      if (!current || current.reconciliationClaimToken !== token) return false;
      const retryDelayMs = nextAt instanceof Date
        ? Math.max(0, Math.floor(nextAt.getTime() - Date.now()))
        : null;
      await transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          ...(event ? { reconciliationData: appendReconciliationEvent(current, event, paymentId) } : {}),
          reconciliationOutcome: outcome,
          ...(nextAt instanceof Date ? {} : { reconciliationNextAt: nextAt }),
          reconciliationClaimToken: null,
          reconciliationClaimExpiresAt: null,
        },
      });
      if (nextAt instanceof Date) {
        await transaction.$executeRaw`
          UPDATE razorpay_checkout_attempts
          SET reconciliation_last_checked_at = now(),
              reconciliation_next_at = now() + (${retryDelayMs} * interval '1 millisecond')
          WHERE id = ${attemptId}::uuid
        `;
      } else {
        await transaction.$executeRaw`
          UPDATE razorpay_checkout_attempts
          SET reconciliation_last_checked_at = now()
          WHERE id = ${attemptId}::uuid
        `;
      }
      return true;
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function restoreReservedStock(attemptId, token, outcome) {
    return database.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
      const attempt = await transaction.razorpayCheckoutAttempt.findUnique({ where: { id: attemptId } });
      if (!attempt) return { kind: 'missing' };
      if (attempt.status !== 'reserved') return { kind: attempt.status };
      if (attempt.reconciliationClaimToken !== token) return { kind: 'claim_lost' };
      const items = attempt.itemsSnapshot;
      if (!Array.isArray(items) || items.length === 0) return { kind: 'invalid_snapshot' };
      const quantities = new Map();
      for (const item of items) {
        const productId = parseProductId(String(item.product_id));
        const quantity = Number(item.quantity);
        if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) return { kind: 'invalid_snapshot' };
        const key = productId.toString();
        quantities.set(key, (quantities.get(key) ?? 0) + quantity);
      }
      const productIds = [...quantities.keys()].map((id) => BigInt(id)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      for (const productId of productIds) {
        await transaction.$queryRaw`SELECT id FROM public.products WHERE id = ${productId} FOR UPDATE`;
        const updated = await transaction.product.updateMany({
          where: { id: productId },
          data: { stockQuantity: { increment: quantities.get(productId.toString()) } },
        });
        if (updated.count !== 1) {
          throw new Error('A reserved product could not be restored; the stock release was rolled back.');
        }
      }
      await transaction.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'released',
          reconciliationData: appendReconciliationEvent(attempt, outcome),
          reconciliationLastCheckedAt: new Date(),
          reconciliationOutcome: outcome,
          reconciliationNextAt: null,
          reconciliationClaimToken: null,
          reconciliationClaimExpiresAt: null,
          captureClaimToken: null,
          captureClaimExpiresAt: null,
        },
      });
      return { kind: 'released' };
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function gatewayState(attempt) {
    let orderId = attempt.razorpayOrderId;
    if (!orderId) {
      let found;
      try {
        found = await gateway.findOrderByReceipt(attemptReceipt(attempt.id));
      } catch {
        return { kind: 'unknown', reason: 'receipt_lookup_failed' };
      }
      if (!found) {
        if (!attempt.gatewayOrderClaimToken && !attempt.gatewayOrderCreationStartedAt) return { kind: 'no_order' };
        const [lease] = await database.$queryRaw`
          SELECT gateway_order_claim_expires_at > now() AS active
          FROM razorpay_checkout_attempts WHERE id = ${attempt.id}::uuid
        `;
        return {
          kind: 'unknown',
          reason: lease.active
            ? 'gateway_order_creation_in_progress'
            : 'gateway_order_receipt_not_found_after_expired_claim',
        };
      }
      try {
        mapGatewayOrder(found, attempt, attemptReceipt(attempt.id));
      } catch {
        return { kind: 'unknown', reason: 'receipt_order_mismatch' };
      }
      orderId = found.id;
      await database.$transaction(async (transaction) => {
        await transaction.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attempt.id}::uuid FOR UPDATE`;
        const current = await transaction.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
        if (current && !current.razorpayOrderId) {
          await transaction.razorpayCheckoutAttempt.update({
            where: { id: attempt.id },
            data: { razorpayOrderId: orderId, gatewayOrderClaimToken: null, gatewayOrderClaimExpiresAt: null },
          });
        } else if (current?.razorpayOrderId !== orderId) {
          throw checkoutError(409, 'A different gateway order is linked to this attempt.');
        }
      }, { maxWait: 10_000, timeout: 15_000 });
    }

    let order;
    let payments;
    try {
      [order, payments] = await Promise.all([
        gateway.fetchOrder(orderId),
        gateway.listOrderPayments(orderId),
      ]);
    } catch {
      return { kind: 'unknown', reason: 'gateway_state_lookup_failed' };
    }
    if (
      order?.id !== orderId ||
      order?.currency !== 'INR' ||
      !Number.isSafeInteger(order?.amount) ||
      BigInt(order.amount) !== attempt.amountPaise ||
      !['created', 'attempted', 'paid'].includes(order?.status)
    ) return { kind: 'unknown', reason: 'gateway_order_state_mismatch' };
    if (order.status === 'paid' && payments.length === 0) return { kind: 'unknown', reason: 'paid_order_without_payment_details' };
    return { kind: 'known', attempt: { ...attempt, razorpayOrderId: orderId }, order, payments };
  }

  function validPaymentForAttempt(attempt, payment) {
    const amount = typeof payment?.amount === 'number' && Number.isSafeInteger(payment.amount)
      ? BigInt(payment.amount)
      : (typeof payment?.amount === 'string' && /^\d+$/.test(payment.amount) ? BigInt(payment.amount) : null);
    return typeof payment?.id === 'string' && payment.order_id === attempt.razorpayOrderId &&
      amount === attempt.amountPaise && payment.currency === 'INR';
  }

  function retryAt(attempt, now = Date.now()) {
    const exponent = Math.min(Number(attempt.reconciliationAttempts ?? 0), 8);
    return new Date(now + Math.min(6 * 60 * 60 * 1000, 60_000 * (2 ** exponent)));
  }

  async function isAttemptExpired(attemptId) {
    const [row] = await database.$queryRaw`
      SELECT expires_at <= now() AS expired
      FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid
    `;
    return row?.expired ?? true;
  }

  return { createOrder, verifyPayment, getAttemptStatus, cancelAttempt, reconcileExpiredAttempts };
}

export const razorpayCheckoutInternals = {
  parseRequest,
  attemptReceipt,
};
