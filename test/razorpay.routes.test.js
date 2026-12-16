import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { createRazorpayRouter } from '../src/modules/payment/razorpay.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'razorpay-route-test-secret';
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const originalSecret = process.env.JWT_SECRET;
const WEBHOOK_SECRET = 'razorpay-route-webhook-test-secret';
process.env.JWT_SECRET = SECRET;
const testAuthentication = createTestAuthentication(SECRET);

after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

function token(role = 'CUSTOMER') {
  return testAuthentication.issueToken(CUSTOMER, role);
}

async function withApi(callback, databaseOverrides = {}) {
  const api = express();
  api.use('/api/payments/razorpay/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
  api.use(express.json());
  const database = {
    razorpayCheckoutAttempt: { findFirst: async () => null },
    razorpayWebhookEvent: {
      create: async ({ data }) => ({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', eventId: data.eventId }),
      findUnique: async () => null,
    },
    ...databaseOverrides,
  };
  api.use('/api/payments/razorpay', createRazorpayRouter(database, {
    authenticate: testAuthentication.authenticate,
    webhookSecret: WEBHOOK_SECRET,
    gateway: {
      keyId: 'rzp_public_test',
      findOrderByReceipt: async () => null,
      createOrder: async () => assert.fail('Gateway should not be called.'),
    },
  }));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/payments/razorpay`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function post(url, { auth = token(), body = {} } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      connection: 'close',
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function get(url, { auth = token() } = {}) {
  return fetch(url, {
    headers: { connection: 'close', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
  });
}

const validBody = {
  addressId: 'address-1',
  idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  items: [{ productId: '9223372036854775807', quantity: 1 }],
};

test('Razorpay initiation and verification reject unauthenticated and non-customer callers', async () => {
  await withApi(async (base) => {
    const verifyUrl = `${base}/verify`;
    assert.equal((await post(`${base}/create-order`, { auth: null, body: validBody })).status, 401);
    assert.equal((await post(`${base}/create-order`, { auth: token('ADMIN'), body: validBody })).status, 403);
    assert.equal((await post(verifyUrl, { auth: null, body: validBody })).status, 401);
    assert.equal((await post(verifyUrl, { auth: token('ADMIN'), body: validBody })).status, 403);
    assert.equal((await post(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/cancel`, { auth: null })).status, 401);
    assert.equal((await post(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/cancel`, { auth: token('ADMIN') })).status, 403);
    assert.equal((await get(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`, { auth: null })).status, 401);
    assert.equal((await get(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`, { auth: token('ADMIN') })).status, 403);
  });
});

test('checkout status is owner-scoped and returns attempt state without sensitive payment data', async () => {
  let query;
  await withApi(async (base) => {
    const response = await get(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.success, true);
    assert.equal(payload.data.status, 'reserved');
    assert.equal(payload.data.canResume, true);
    assert.equal(payload.data.terminal, false);
    assert.equal(payload.data.order, null);
    assert.equal(payload.data.amountPaise, '12345');
    assert.equal(payload.data.keyId, 'rzp_public_test');
    assert.equal('razorpaySignature' in payload.data, false);
    assert.equal('itemsSnapshot' in payload.data, false);
    assert.deepEqual(query.where, {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      userId: CUSTOMER,
    });
  }, {
    razorpayCheckoutAttempt: {
      findFirst: async (args) => {
        query = args;
        return {
          id: args.where.id,
          status: 'reserved',
          razorpayOrderId: 'order_existing',
          amountPaise: 12345n,
          expiresAt: new Date(Date.now() + 60_000),
          reconciliationOutcome: null,
          reconciliationNextAt: null,
          order: null,
        };
      },
    },
  });
});

test('checkout status returns 404 for an attempt not owned by the authenticated customer', async () => {
  await withApi(async (base) => {
    const response = await get(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`);
    assert.equal(response.status, 404);
  });
});

test('released attempts under late-payment review remain nonterminal for Flutter recovery', async () => {
  await withApi(async (base) => {
    const response = await get(`${base}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/status`);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.status, 'released');
    assert.equal(data.terminal, false);
    assert.equal(data.reconciliationOutcome, 'late_captured_payment_after_release');
  }, {
    razorpayCheckoutAttempt: {
      findFirst: async () => ({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'released',
        razorpayOrderId: 'order_old',
        amountPaise: 12345n,
        expiresAt: new Date(Date.now() - 60_000),
        reconciliationOutcome: 'late_captured_payment_after_release',
        reconciliationNextAt: null,
        order: null,
      }),
    },
  });
});

test('Razorpay initiation validates BigInt IDs, quantity, and rejects client totals', async () => {
  await withApi(async (base) => {
    const url = `${base}/create-order`;
    const invalidId = await post(url, {
      body: { ...validBody, items: [{ productId: '9223372036854775808', quantity: 1 }] },
    });
    assert.equal(invalidId.status, 400);

    const invalidQuantity = await post(url, {
      body: { ...validBody, items: [{ productId: '4', quantity: 0 }] },
    });
    assert.equal(invalidQuantity.status, 400);

    const excessiveQuantity = await post(url, {
      body: { ...validBody, items: [{ productId: '4', quantity: 2_147_483_648 }] },
    });
    assert.equal(excessiveQuantity.status, 400);

    const clientPrice = await post(url, {
      body: { ...validBody, total: 1 },
    });
    assert.equal(clientPrice.status, 400);
  });
});

test('Razorpay verification validates required fields without reaching the gateway', async () => {
  await withApi(async (base) => {
    const response = await post(`${base}/verify`, {
      body: {
        attemptId: 'not-a-uuid',
        razorpayOrderId: 'order_test',
        razorpayPaymentId: 'pay_test',
        razorpaySignature: '0'.repeat(64),
      },
    });
    assert.equal(response.status, 400);
  });
});

test('public webhook route rejects missing and invalid signatures without JWT authentication', async () => {
  await withApi(async (base) => {
    const rawBody = Buffer.from('{ "entity":"event", "event":"payment.captured", "payload":{"payment":{"entity":{"id":"pay_route","order_id":"order_route"}}} }');
    const unsigned = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { connection: 'close', 'content-type': 'application/json' },
      body: rawBody,
    });
    assert.equal(unsigned.status, 400);

    const invalid = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/json',
        'x-razorpay-signature': '0'.repeat(64),
      },
      body: rawBody,
    });
    assert.equal(invalid.status, 400);

    const malformed = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/json',
        'x-razorpay-signature': 'z'.repeat(64),
      },
      body: rawBody,
    });
    assert.equal(malformed.status, 400);

    const validSignature = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
    const signed = await fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { connection: 'close', 'content-type': 'application/json', 'x-razorpay-signature': validSignature },
      body: rawBody,
    });
    assert.equal(signed.status, 202); // public endpoint accepted a valid signed event into durable intake.
  });
});
