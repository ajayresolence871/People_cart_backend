import { Prisma } from '@prisma/client';

const MAX_BIGINT = 9223372036854775807n;

function paymentMatchesAttempt(attempt, payment) {
  const amount = typeof payment?.amount === 'number' && Number.isSafeInteger(payment.amount)
    ? BigInt(payment.amount)
    : (typeof payment?.amount === 'string' && /^\d+$/.test(payment.amount) ? BigInt(payment.amount) : null);
  return payment?.id && payment?.order_id === attempt.razorpayOrderId &&
    amount === attempt.amountPaise && payment?.currency === 'INR' && payment.status === 'captured';
}

function parseProductId(value) {
  const text = String(value ?? '');
  if (!/^[1-9]\d{0,18}$/.test(text)) return null;
  const parsed = BigInt(text);
  return parsed <= MAX_BIGINT ? parsed : null;
}

function eventList(attempt, type, paymentId) {
  const prior = Array.isArray(attempt.reconciliationData) ? attempt.reconciliationData : [];
  return [...prior, { type, ...(paymentId ? { paymentId } : {}), at: new Date().toISOString() }];
}

async function appendEvent(database, attemptId, userId, type, paymentId) {
  await database.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
    const attempt = await tx.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
    if (!attempt) return;
    await tx.razorpayCheckoutAttempt.update({
      where: { id: attemptId },
      data: { reconciliationData: eventList(attempt, type, paymentId) },
    });
  }, { maxWait: 10_000, timeout: 15_000 });
}

/** Finalize a payment only after a server-authenticated Razorpay API response says captured. */
export async function finalizeCapturedAttempt(database, { attemptId, userId, payment }) {
  const attempt = await database.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
  if (!attempt) return { kind: 'missing' };
  if (!paymentMatchesAttempt(attempt, payment)) return { kind: 'mismatch' };

  const paymentId = payment.id;
  const marked = await database.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
    const current = await tx.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
    if (!current) return { kind: 'missing' };
    if (current.razorpayOrderId !== payment.order_id) return { kind: 'mismatch' };
    if (current.razorpayPaymentId && current.razorpayPaymentId !== paymentId) {
      await tx.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: { reconciliationData: eventList(current, 'different_captured_payment', paymentId) },
      });
      return { kind: 'conflict' };
    }
    if (current.status === 'completed' && current.orderId) {
      const order = await tx.order.findUnique({ where: { id: current.orderId } });
      return order ? { kind: 'completed', order } : { kind: 'missing_order' };
    }
    if (current.status !== 'reserved') {
      await tx.razorpayCheckoutAttempt.update({
        where: { id: attemptId },
        data: {
          reconciliationData: eventList(current, 'captured_payment_on_inactive_attempt', paymentId),
          reconciliationLastCheckedAt: new Date(),
          reconciliationOutcome: 'captured_payment_on_inactive_attempt',
          // Keep late captures on released attempts visible to the worker and
          // operators. Do not restore stock or create a second order here.
          reconciliationNextAt: new Date(Date.now() + 60_000),
        },
      });
      return { kind: 'inactive' };
    }
    await tx.razorpayCheckoutAttempt.update({
      where: { id: attemptId },
      data: {
        razorpayPaymentId: paymentId,
        captureClaimToken: null,
        captureClaimExpiresAt: null,
      },
    });
    return { kind: 'ready' };
  }, { maxWait: 10_000, timeout: 15_000 });

  if (marked.kind !== 'ready') return marked;

  try {
    const order = await database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
      const current = await tx.razorpayCheckoutAttempt.findFirst({ where: { id: attemptId, userId } });
      if (!current || current.razorpayPaymentId !== paymentId) throw new Error('Captured payment association changed.');
      if (current.status === 'completed' && current.orderId) {
        const existing = await tx.order.findUnique({ where: { id: current.orderId } });
        if (existing) return existing;
        throw new Error('Completed payment has no linked order.');
      }
      if (current.status !== 'reserved') throw new Error('Checkout attempt is no longer reserved.');
      const snapshot = current.itemsSnapshot;
      if (!Array.isArray(snapshot) || snapshot.length === 0) throw new Error('Saved checkout items are unavailable.');
      const orderItems = snapshot.map((item) => {
        const productId = parseProductId(item.product_id);
        const quantity = Number(item.quantity);
        if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
          throw new Error('Saved checkout items are invalid.');
        }
        return {
          productId,
          productName: String(item.product_name),
          quantity,
          unitPrice: new Prisma.Decimal(String(item.unit_price)),
        };
      });
      const created = await tx.order.create({
        data: {
          userId,
          ...(current.householdId ? { householdId: current.householdId, householdName: current.householdName } : {}),
          totalAmount: current.totalAmount,
          status: 'placed',
          deliveryAddressSnapshot: current.addressSnapshot,
          paymentMethod: 'razorpay',
          paymentStatus: 'paid',
          items: { create: orderItems },
        },
      });
      await tx.razorpayCheckoutAttempt.update({
        where: { id: current.id },
        data: {
          status: 'completed',
          orderId: created.id,
          razorpayPaymentId: paymentId,
          captureClaimToken: null,
          captureClaimExpiresAt: null,
          reconciliationOutcome: 'finalized',
          reconciliationNextAt: null,
          reconciliationLastCheckedAt: new Date(),
          reconciliationClaimToken: null,
          reconciliationClaimExpiresAt: null,
        },
      });
      if (current.householdId) {
        await tx.$queryRaw`SELECT id FROM public.households WHERE id = ${current.householdId} FOR UPDATE`;
        await tx.sharedBasketItem.deleteMany({
          where: {
            householdId: current.householdId,
            OR: snapshot.filter((item) => item.shared_basket_item_id).map((item) => ({
              id: BigInt(String(item.shared_basket_item_id)),
              productId: BigInt(String(item.product_id)),
              quantity: Number(item.quantity),
            })),
          },
        });
      }
      return created;
    }, { maxWait: 10_000, timeout: 15_000 });
    return { kind: 'completed', order };
  } catch (error) {
    try {
      await appendEvent(database, attemptId, userId, 'captured_payment_finalization_failed', paymentId);
    } catch { /* retain the canonical payment marker for a later retry */ }
    throw error;
  }
}
