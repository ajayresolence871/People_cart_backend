import { createHash } from 'node:crypto';
import { finalizeCapturedAttempt } from './razorpay.finalization.js';
import { createRazorpayGateway, RazorpayGatewayError, verifyWebhookSignature } from './razorpay.gateway.js';

const SUPPORTED_EVENTS = new Set([
  'payment.captured',
  'order.paid',
  'payment.authorized',
  'payment.failed',
]);
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const DEFAULT_LEASE_MS = 60_000;

function eventEntities(event) {
  const payment = event?.payload?.payment?.entity;
  const order = event?.payload?.order?.entity;
  const paymentOrderId = typeof payment?.order_id === 'string' && ORDER_ID.test(payment.order_id)
    ? payment.order_id
    : null;
  const orderEntityId = typeof order?.id === 'string' && ORDER_ID.test(order.id)
    ? order.id
    : null;
  return {
    paymentId: typeof payment?.id === 'string' && PAYMENT_ID.test(payment.id) ? payment.id : null,
    orderId: paymentOrderId ?? orderEntityId,
    orderMismatch: Boolean(paymentOrderId && orderEntityId && paymentOrderId !== orderEntityId),
  };
}

function safeErrorLabel(value, fallback) {
  return typeof value === 'string' && /^[a-z0-9_-]{1,60}$/i.test(value) ? value.toLowerCase() : fallback;
}

function classifyProcessingError(error) {
  if (error instanceof RazorpayGatewayError) {
    const code = safeErrorLabel(error.code, 'gateway_error');
    if (code === 'configuration' || error.status === 401 || error.status === 403) {
      return { status: 'parked', outcome: `gateway_configuration_${code}` };
    }
    if (error.status === 429 || error.status === 408 || error.status === null || error.status >= 500) {
      return { status: 'retry', outcome: `gateway_transient_${error.status ?? 'network'}_${code}` };
    }
    if (code === 'invalid_response' || code === 'incomplete_payment_list') {
      return { status: 'manual_review', outcome: `gateway_invalid_data_${code}` };
    }
    if ([400, 404, 422].includes(error.status)) {
      return { status: 'manual_review', outcome: `gateway_rejected_${error.status}_${code}` };
    }
    if (error.status >= 400) {
      return { status: 'manual_review', outcome: `gateway_rejected_${error.status}_${code}` };
    }
  }
  const name = safeErrorLabel(error?.name, 'unknown_error');
  const code = safeErrorLabel(error?.code, 'no_code');
  return { status: 'retry', outcome: `unknown_${name}_${code}`.slice(0, 120) };
}

function paymentMatchesAttempt(payment, attempt) {
  const amount = typeof payment?.amount === 'number' && Number.isSafeInteger(payment.amount)
    ? BigInt(payment.amount)
    : typeof payment?.amount === 'string' && /^\d+$/.test(payment.amount)
      ? BigInt(payment.amount)
      : null;
  return payment?.id && payment?.id.startsWith('pay_') &&
    payment.order_id === attempt.razorpayOrderId && amount === attempt.amountPaise &&
    payment.currency === 'INR';
}

export function createRazorpayWebhookController(
  database,
  {
    gateway = createRazorpayGateway(),
    webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET,
    leaseMs = DEFAULT_LEASE_MS,
  } = {},
) {
  async function receive(req, res) {
    if (typeof webhookSecret !== 'string' || !webhookSecret) {
      return res.status(503).json({ success: false, message: 'Webhook verification is not configured.' });
    }
    const signature = req.get('X-Razorpay-Signature');
    if (!verifyWebhookSignature(req.body, signature, webhookSecret)) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook signature.' });
    }

    let event;
    try {
      event = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({ success: false, message: 'Invalid webhook JSON.' });
    }
    if (!event || typeof event !== 'object' || Array.isArray(event) ||
        event.entity !== 'event' || typeof event.event !== 'string' || event.event.length > 100) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook event.' });
    }

    const headerEventId = req.get('x-razorpay-event-id');
    if (headerEventId !== undefined &&
        (typeof headerEventId !== 'string' || headerEventId.length < 1 || headerEventId.length > 255 || /[^\x21-\x7e]/.test(headerEventId))) {
      return res.status(400).json({ success: false, message: 'Invalid Razorpay event ID.' });
    }
    const { paymentId, orderId, orderMismatch } = eventEntities(event);
    const supported = SUPPORTED_EVENTS.has(event.event);
    const initialStatus = !supported ? 'ignored' : orderMismatch || !paymentId ? 'manual_review' : 'pending';
    const outcome = !supported
      ? 'unsupported_event_type'
      : orderMismatch ? 'webhook_order_payment_mismatch'
        : paymentId ? 'received' : 'missing_payment_identifier';
    const eventId = headerEventId ?? null;
    const rawBodySha256 = createHash('sha256').update(req.body).digest('hex');

    try {
      const saved = await database.razorpayWebhookEvent.create({
        data: {
          eventId,
          eventType: event.event,
          paymentId,
          orderId,
          accountId: typeof event.account_id === 'string' ? event.account_id.slice(0, 255) : null,
          rawBodySha256,
          processingStatus: initialStatus,
          lastOutcome: outcome,
          ...(initialStatus === 'ignored' || initialStatus === 'manual_review' ? { processedAt: new Date() } : {}),
        },
        select: { id: true },
      });
      return res.status(initialStatus === 'pending' ? 202 : 200).json({
        success: true,
        data: { accepted: true, eventRecordId: saved.id, processingStatus: initialStatus },
      });
    } catch (error) {
      if (eventId && error?.code === 'P2002') {
        try {
          const existing = await database.razorpayWebhookEvent.findUnique({
            where: { eventId },
            select: { id: true, processingStatus: true, rawBodySha256: true },
          });
          if (existing) {
            if (existing.rawBodySha256 !== rawBodySha256) {
              try {
                await database.razorpayWebhookEventConflict.create({
                  data: {
                    eventId,
                    originalDigest: existing.rawBodySha256,
                    conflictingDigest: rawBodySha256,
                  },
                });
              } catch (auditError) {
                // Repeated conflicting delivery is idempotent under the composite unique key.
                if (auditError?.code !== 'P2002') throw auditError;
              }
              return res.status(409).json({ success: false, message: 'Razorpay event ID conflicts with a previously stored payload.' });
            }
            return res.status(200).json({
              success: true,
              data: { accepted: true, duplicate: true, processingStatus: existing.processingStatus },
            });
          }
        } catch (lookupError) {
          console.error('Razorpay webhook duplicate resolution failed; returning retryable response.');
          return res.status(503).json({ success: false, message: 'Webhook could not be durably resolved. Razorpay should retry.' });
        }
      }
      console.error('Razorpay webhook intake failed; returning retryable response.');
      return res.status(503).json({ success: false, message: 'Webhook could not be durably stored. Razorpay should retry.' });
    }
  }

  async function claimBatch(limit = 25) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Webhook batch limit must be between 1 and 100.');
    }
    return database.$transaction(async (tx) => tx.$queryRaw`
      WITH due AS (
        SELECT id
        FROM razorpay_webhook_events
        WHERE (processing_status IN ('pending', 'retry') OR
               (processing_status = 'processing' AND processing_claim_expires_at <= now()))
          AND (next_attempt_at IS NULL OR next_attempt_at <= now())
          AND (processing_claim_expires_at IS NULL OR processing_claim_expires_at <= now())
        ORDER BY received_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE razorpay_webhook_events AS event
      SET processing_status = 'processing',
          processing_claim_token = gen_random_uuid(),
          processing_claim_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
          retry_count = event.retry_count + 1,
          last_outcome = 'processing'
      FROM due
      WHERE event.id = due.id
      RETURNING event.id, event.processing_claim_token
    `, { maxWait: 10_000, timeout: 15_000 });
  }

  async function finish(id, token, { status, outcome, nextAttemptAt = null }) {
    return database.$transaction(async (tx) => {
      const owned = await tx.$queryRaw`
        SELECT id FROM razorpay_webhook_events
        WHERE id = ${id}::uuid AND processing_claim_token = ${token}::uuid
          AND processing_claim_expires_at > now()
        FOR UPDATE
      `;
      if (owned.length === 0) return false;
      const current = await tx.razorpayWebhookEvent.findUnique({ where: { id } });
      if (!current || current.processingClaimToken !== token) return false;
      const retryDelayMs = nextAttemptAt instanceof Date
        ? Math.max(0, Math.floor(nextAttemptAt.getTime() - Date.now()))
        : null;
      await tx.razorpayWebhookEvent.update({
        where: { id },
        data: {
          processingStatus: status,
          lastOutcome: outcome,
          lastError: status === 'retry' || status === 'parked' ? outcome.slice(0, 80) : null,
          processedAt: status === 'retry' ? null : new Date(),
          processingClaimToken: null,
          processingClaimExpiresAt: null,
          ...(status === 'retry' ? {} : { nextAttemptAt: null }),
        },
      });
      if (status === 'retry') {
        await tx.$executeRaw`
          UPDATE razorpay_webhook_events
          SET next_attempt_at = now() + (${retryDelayMs} * interval '1 millisecond')
          WHERE id = ${id}::uuid
        `;
      }
      return true;
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function renewClaim(id, token) {
    const rows = await database.$queryRaw`
      UPDATE razorpay_webhook_events
      SET processing_claim_expires_at = now() + (${leaseMs} * interval '1 millisecond')
      WHERE id = ${id}::uuid AND processing_status = 'processing'
        AND processing_claim_token = ${token}::uuid
        AND processing_claim_expires_at > now()
      RETURNING id
    `;
    return rows.length === 1;
  }

  async function assertClaimActive(id, token, claimState) {
    if (claimState.lost) throw new Error('Webhook processing claim was lost.');
    const rows = await database.$queryRaw`
      SELECT id FROM razorpay_webhook_events
      WHERE id = ${id}::uuid AND processing_status = 'processing'
        AND processing_claim_token = ${token}::uuid
        AND processing_claim_expires_at > now()
    `;
    if (rows.length !== 1) {
      claimState.lost = true;
      throw new Error('Webhook processing claim was lost.');
    }
  }

  async function recordAttemptOutcome(attempt, outcome, paymentId) {
    await database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM razorpay_checkout_attempts WHERE id = ${attempt.id}::uuid FOR UPDATE`;
      const current = await tx.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      if (!current) return;
      const prior = Array.isArray(current.reconciliationData) ? current.reconciliationData : [];
      await tx.razorpayCheckoutAttempt.update({
        where: { id: current.id },
        data: {
          reconciliationData: [...prior, { type: outcome, paymentId, at: new Date().toISOString() }],
          reconciliationOutcome: outcome,
          reconciliationLastCheckedAt: new Date(),
        },
      });
    }, { maxWait: 10_000, timeout: 15_000 });
  }

  async function processEvent(eventRecord, assertActive) {
    if (!SUPPORTED_EVENTS.has(eventRecord.eventType)) {
      return { status: 'ignored', outcome: 'unsupported_event_type' };
    }
    if (!eventRecord.paymentId) {
      return { status: 'manual_review', outcome: 'missing_payment_identifier' };
    }
    const payment = await gateway.fetchPayment(eventRecord.paymentId);
    if (!payment || payment.id !== eventRecord.paymentId || !ORDER_ID.test(payment.order_id ?? '')) {
      return { status: 'manual_review', outcome: 'gateway_payment_identity_invalid' };
    }
    if (eventRecord.orderId && eventRecord.orderId !== payment.order_id) {
      return { status: 'manual_review', outcome: 'webhook_order_payment_mismatch' };
    }
    const attempt = await database.razorpayCheckoutAttempt.findFirst({
      where: { razorpayOrderId: payment.order_id },
    });
    if (!attempt) return { status: 'manual_review', outcome: 'checkout_attempt_not_found' };
    if (!paymentMatchesAttempt(payment, attempt)) {
      await recordAttemptOutcome(attempt, 'webhook_payment_mismatch', payment.id);
      return { status: 'manual_review', outcome: 'payment_does_not_match_checkout_attempt' };
    }

    if (payment.status === 'captured') {
      await assertActive();
      const result = await finalizeCapturedAttempt(database, {
        attemptId: attempt.id,
        userId: attempt.userId,
        payment,
      });
      if (result.kind === 'completed') return { status: 'processed', outcome: 'captured_payment_finalized' };
      if (result.kind === 'inactive') return { status: 'manual_review', outcome: 'captured_payment_on_inactive_attempt' };
      if (result.kind === 'conflict') return { status: 'manual_review', outcome: 'conflicting_captured_payment' };
      await recordAttemptOutcome(attempt, 'webhook_captured_payment_not_finalized', payment.id);
      return { status: 'manual_review', outcome: `captured_payment_${result.kind}` };
    }
    if (payment.status === 'authorized') {
      return { status: 'processed', outcome: 'authorized_payment_not_paid' };
    }
    if (payment.status === 'failed' || payment.status === 'cancelled') {
      return { status: 'processed', outcome: 'failed_payment_observed_stock_retained' };
    }
    return { status: 'retry', outcome: 'gateway_payment_state_pending' };
  }

  async function processBatch({ limit = 25 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Webhook batch limit must be between 1 and 100.');
    }
    const summary = { claimed: 0, processed: 0, ignored: 0, manualReview: 0, parked: 0, retry: 0, lostClaim: 0 };
    // Claim one row at a time so events waiting behind a slow gateway call do not
    // consume their lease before processing starts.
    for (let index = 0; index < limit; index += 1) {
      const [claim] = await claimBatch(1);
      if (!claim) break;
      summary.claimed += 1;
      const token = claim.processing_claim_token;
      const claimState = { lost: false, renewalRunning: false };
      const heartbeat = setInterval(async () => {
        if (claimState.lost || claimState.renewalRunning) return;
        claimState.renewalRunning = true;
        try {
          if (!await renewClaim(claim.id, token)) claimState.lost = true;
        } catch {
          // If ownership cannot be renewed, fail closed; the durable lease can be reclaimed.
          claimState.lost = true;
        } finally {
          claimState.renewalRunning = false;
        }
      }, Math.max(25, Math.floor(leaseMs / 3)));
      heartbeat.unref?.();
      let eventRecord;
      try {
        eventRecord = await database.razorpayWebhookEvent.findUnique({ where: { id: claim.id } });
        if (!eventRecord || eventRecord.processingClaimToken !== token) {
          summary.lostClaim += 1;
          continue;
        }
        const result = await processEvent(eventRecord, () => assertClaimActive(claim.id, token, claimState));
        let nextAttemptAt = null;
        if (result.status === 'retry') {
          const exponent = Math.min(Math.max(eventRecord.retryCount - 1, 0), 8);
          nextAttemptAt = new Date(Date.now() + Math.min(6 * 60 * 60 * 1000, 15_000 * (2 ** exponent)));
        }
        const completed = await finish(claim.id, token, { ...result, nextAttemptAt });
        if (!completed) {
          summary.lostClaim += 1;
          continue;
        }
        if (result.status === 'processed') summary.processed += 1;
        else if (result.status === 'ignored') summary.ignored += 1;
        else if (result.status === 'manual_review') summary.manualReview += 1;
        else if (result.status === 'parked') summary.parked += 1;
        else summary.retry += 1;
      } catch (error) {
        if (claimState.lost || error?.message === 'Webhook processing claim was lost.') {
          summary.lostClaim += 1;
          continue;
        }
        const classification = classifyProcessingError(error);
        let nextAttemptAt = null;
        if (classification.status === 'retry') {
          const exponent = Math.min(Math.max((eventRecord?.retryCount ?? 1) - 1, 0), 8);
          nextAttemptAt = new Date(Date.now() + Math.min(6 * 60 * 60 * 1000, 15_000 * (2 ** exponent)));
        }
        const completed = await finish(claim.id, token, { ...classification, nextAttemptAt });
        if (!completed) {
          summary.lostClaim += 1;
          continue;
        }
        if (classification.status === 'parked') summary.parked += 1;
        else if (classification.status === 'manual_review') summary.manualReview += 1;
        else summary.retry += 1;
      } finally {
        clearInterval(heartbeat);
      }
    }
    return summary;
  }

  return { receive, processBatch };
}
