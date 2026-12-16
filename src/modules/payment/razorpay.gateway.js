import { createHmac, timingSafeEqual } from 'node:crypto';

const RAZORPAY_API = 'https://api.razorpay.com/v1';

export class RazorpayGatewayError extends Error {
  constructor(status = null, code = null, cause = undefined) {
    super('Razorpay request failed.', { cause });
    this.name = 'RazorpayGatewayError';
    this.status = status;
    this.code = code;
  }
}

export function verifyWebhookSignature(rawBody, signature, webhookSecret) {
  if (!Buffer.isBuffer(rawBody) || typeof webhookSecret !== 'string' || !webhookSecret) return false;
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', webhookSecret).update(rawBody).digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function createRazorpayGateway({
  fetchImpl = globalThis.fetch,
  keyId = process.env.RAZORPAY_KEY_ID,
  keySecret = process.env.RAZORPAY_KEY_SECRET,
  timeoutMs = 12_000,
} = {}) {
  async function request(path, { method = 'GET', body } = {}) {
    assertConfigured();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    let response;
    try {
      response = await fetchImpl(`${RAZORPAY_API}${path}`, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      throw new RazorpayGatewayError(null, 'network_or_timeout', error);
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      throw new RazorpayGatewayError(response.status, 'invalid_response', error);
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      const code = payload?.error?.code;
      throw new RazorpayGatewayError(
        response.status,
        typeof code === 'string' ? code : 'http_error',
      );
    }
    return payload;
  }

  function assertConfigured() {
    if (
      typeof keyId !== 'string' ||
      !keyId.trim() ||
      typeof keySecret !== 'string' ||
      !keySecret.trim()
    ) {
      throw new RazorpayGatewayError(null, 'configuration');
    }
  }

  function verifyPaymentSignature(orderId, paymentId, signature) {
    assertConfigured();
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
    const expected = createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`, 'utf8')
      .digest();
    const actual = Buffer.from(signature, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  return {
    keyId,
    assertConfigured,
    async findOrderByReceipt(receipt) {
      const query = new URLSearchParams({ receipt, count: '100' });
      const result = await request(`/orders?${query.toString()}`);
      if (!result || !Array.isArray(result.items)) {
        throw new RazorpayGatewayError(200, 'invalid_response');
      }
      const matches = result.items.filter((item) => item?.receipt === receipt);
      if (matches.length > 1) {
        throw new RazorpayGatewayError(200, 'duplicate_receipt');
      }
      return matches[0] ?? null;
    },
    createOrder({ receipt, amountPaise, attemptId }) {
      return request('/orders', {
        method: 'POST',
        body: {
          amount: amountPaise,
          currency: 'INR',
          receipt,
          notes: { checkout_attempt_id: attemptId },
        },
      });
    },
    verifyPaymentSignature,
    fetchPayment(paymentId) {
      return request(`/payments/${encodeURIComponent(paymentId)}`);
    },
    fetchOrder(orderId) {
      return request(`/orders/${encodeURIComponent(orderId)}`);
    },
    async listOrderPayments(orderId) {
      const query = new URLSearchParams({ count: '100' });
      const result = await request(`/orders/${encodeURIComponent(orderId)}/payments?${query.toString()}`);
      if (!result || !Array.isArray(result.items) || result.items.length >= 100 || result.has_more === true) {
        throw new RazorpayGatewayError(200, 'incomplete_payment_list');
      }
      return result.items;
    },
    capturePayment(paymentId, { amountPaise, currency }) {
      return request(`/payments/${encodeURIComponent(paymentId)}/capture`, {
        method: 'POST',
        body: { amount: amountPaise, currency },
      });
    },
  };
}
