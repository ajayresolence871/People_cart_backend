import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after, afterEach, before } from 'node:test';
import jwt from 'jsonwebtoken';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalSecret = process.env.JWT_SECRET;
const testSecret = randomUUID();
process.env.JWT_SECRET = testSecret;

const [{ default: prisma }, { createRazorpayRouter }, { createRazorpayGateway, RazorpayGatewayError }, { createRazorpayController }, { createRazorpayWebhookController }] =
  await Promise.all([
    import('../src/config/database.js'),
    import('../src/modules/payment/razorpay.routes.js'),
    import('../src/modules/payment/razorpay.gateway.js'),
    import('../src/modules/payment/razorpay.controller.js'),
    import('../src/modules/payment/razorpay.webhook.js'),
  ]);

function makeDeferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeGateway({ holdCreate = false, acceptThenTimeout = false, holdCapture = false, holdPaymentList = false, failFetchAfterCaptureOnce = false, holdPaymentFetch = false } = {}) {
  const state = {
    orders: new Map(),
    payments: new Map(),
    createCalls: [],
    captureCalls: [],
    captureAccepted: false,
    createFailure: false,
    createStarted: makeDeferred(),
    releaseCreate: makeDeferred(),
    captureStarted: makeDeferred(),
    releaseCapture: makeDeferred(),
    paymentListStarted: makeDeferred(),
    releasePaymentList: makeDeferred(),
    paymentFetchStarted: makeDeferred(),
    paymentFetchFirstStarted: makeDeferred(),
    releasePaymentFetch: makeDeferred(),
    paymentFetchCount: 0,
    paymentFetchHook: null,
    receiptLookupStarted: makeDeferred(),
    releaseReceiptLookup: makeDeferred(),
    holdPaymentList,
    failFetchAfterCaptureOnce,
    hideReceipt: false,
    holdReceiptLookup: false,
    failPaymentList: false,
    holdPaymentFetch,
  };
  const gateway = createRazorpayGateway({
    keyId: 'rzp_public_test',
    keySecret: 'mock_secret_never_returned',
    fetchImpl: async (url, options) => {
      const parsedUrl = new URL(url);
      if (options.method === 'GET' && parsedUrl.pathname === '/v1/orders') {
        const receipt = parsedUrl.searchParams.get('receipt');
        const items = state.hideReceipt ? [] : [...state.orders.values()].filter((order) => order.receipt === receipt);
        if (state.holdReceiptLookup) {
          state.receiptLookupStarted.resolve();
          await state.releaseReceiptLookup.promise;
        }
        return Response.json({ items });
      }
      if (parsedUrl.pathname.startsWith('/v1/payments/')) {
        const parts = parsedUrl.pathname.split('/').filter(Boolean);
        const paymentId = parts[2];
        if (parts[3] === 'capture') {
          const captureBody = JSON.parse(options.body);
          state.captureCalls.push({ paymentId, ...captureBody });
          state.captureStarted.resolve();
          if (holdCapture) await state.releaseCapture.promise;
          const payment = state.payments.get(paymentId);
          if (!payment) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
          payment.status = 'captured';
          state.captureAccepted = true;
          return Response.json({ ...payment });
        }
        const payment = state.payments.get(paymentId);
        if (state.paymentFetchHook) {
          state.paymentFetchCount += 1;
          const callNumber = state.paymentFetchCount;
          state.paymentFetchFirstStarted.resolve();
          if (callNumber >= 2) state.paymentFetchStarted.resolve();
          await state.paymentFetchHook(callNumber);
        } else if (state.holdPaymentFetch) {
          state.paymentFetchCount += 1;
          state.paymentFetchFirstStarted.resolve();
          if (state.paymentFetchCount >= 2) state.paymentFetchStarted.resolve();
          await state.releasePaymentFetch.promise;
        }
        if (state.captureAccepted && state.failFetchAfterCaptureOnce) {
          state.failFetchAfterCaptureOnce = false;
          return Response.json({ error: { code: 'server_error' } }, { status: 502 });
        }
        return payment
          ? Response.json({ ...payment })
          : Response.json({ error: { code: 'not_found' } }, { status: 404 });
      }
      if (parsedUrl.pathname.startsWith('/v1/orders/') && parsedUrl.pathname.endsWith('/payments')) {
        if (state.failPaymentList) return Response.json({ error: { code: 'server_error' } }, { status: 502 });
        const orderId = parsedUrl.pathname.split('/').filter(Boolean)[2];
        const items = [...state.payments.values()].filter((payment) => payment.order_id === orderId);
        if (state.holdPaymentList) {
          state.paymentListStarted.resolve();
          await state.releasePaymentList.promise;
        }
        return Response.json({ items });
      }
      if (options.method === 'GET' && parsedUrl.pathname.startsWith('/v1/orders/')) {
        const orderId = parsedUrl.pathname.split('/').filter(Boolean)[2];
        const order = [...state.orders.values()].find((item) => item.id === orderId);
        return order
          ? Response.json({ ...order, status: order.status ?? 'created' })
          : Response.json({ error: { code: 'not_found' } }, { status: 404 });
      }
      assert.equal(options.method, 'POST');
      assert.equal(parsedUrl.pathname, '/v1/orders');
      assert.match(options.headers.Authorization, /^Basic /);
      assert.equal(options.headers.Authorization.includes('mock_secret_never_returned'), false);
      const request = JSON.parse(options.body);
      state.createCalls.push(request);
      state.createStarted.resolve();
      if (holdCreate) await state.releaseCreate.promise;
      if (state.createFailure) {
        return Response.json({ error: { code: 'bad_request', description: 'private raw response' } }, { status: 400 });
      }
      const order = {
        id: `order_test${state.createCalls.length}`,
        entity: 'order',
        receipt: request.receipt,
        amount: request.amount,
        currency: request.currency,
        status: 'created',
      };
      state.orders.set(request.receipt, order);
      if (acceptThenTimeout) {
        throw new DOMException('mock response timeout', 'AbortError');
      }
      return Response.json(order, { status: 200 });
    },
  });
  return { gateway, state };
}

async function createFixture({ price = '20.25', stock = 8, available = true, categoryActive = true, maxPurchaseQuantity = null } = {}) {
  const fixture = { userIds: [], productId: null, extraProductIds: [], categoryId: null, addressIds: [], householdIds: [] };
  try {
    const users = await Promise.all(
      ['Razorpay Customer A', 'Razorpay Customer B'].map((fullName) =>
        prisma.user.create({
          data: {
            fullName,
            email: `${randomUUID()}@razorpay.integration.test`,
            passwordHash: 'integration-test-only',
            role: 'CUSTOMER',
          },
        }),
      ),
    );
    fixture.userIds.push(...users.map((user) => user.id));
    const category = await prisma.category.create({
      data: { name: `Razorpay Category ${randomUUID()}`, isActive: categoryActive },
    });
    fixture.categoryId = category.id;
    const product = await prisma.product.create({
      data: {
        name: `Razorpay Product ${randomUUID()}`,
        price,
        stockQuantity: stock,
        maxPurchaseQuantity,
        isAvailable: available,
        categoryId: category.id,
      },
    });
    fixture.productId = product.id;
    const addresses = await Promise.all(users.map((user, index) =>
      prisma.customerAddress.create({
        data: {
          userId: user.id,
          id: `razorpay-address-${randomUUID()}`,
          tag: 'Home',
          houseNo: `${index + 1} Test Street`,
          area: 'Integration Area',
          landmark: '',
          recipientName: user.fullName,
          phoneNumber: '9000000000',
        },
      }),
    ));
    fixture.addressIds.push(...addresses.map((address) => address.id));
    return { fixture, users, product, addresses };
  } catch (error) {
    await cleanup(fixture);
    throw error;
  }
}

async function cleanup(fixture) {
  if (fixture.userIds.length) {
    await prisma.razorpayCheckoutAttempt.updateMany({ where: { userId: { in: fixture.userIds } }, data: { orderId: null } });
    await prisma.order.deleteMany({ where: { userId: { in: fixture.userIds } } });
    await prisma.razorpayCheckoutAttempt.deleteMany({ where: { userId: { in: fixture.userIds } } });
    if (fixture.householdIds.length) {
      await prisma.sharedBasketItem.deleteMany({ where: { householdId: { in: fixture.householdIds } } });
      await prisma.householdMember.deleteMany({ where: { householdId: { in: fixture.householdIds } } });
      await prisma.household.deleteMany({ where: { id: { in: fixture.householdIds } } });
    }
    await prisma.customerAddress.deleteMany({ where: { userId: { in: fixture.userIds } } });
  }
  if (fixture.categoryId !== null) {
    await prisma.product.deleteMany({ where: { categoryId: fixture.categoryId } });
  }
  if (fixture.categoryId !== null) await prisma.category.deleteMany({ where: { id: fixture.categoryId } });
  if (fixture.userIds.length) await prisma.user.deleteMany({ where: { id: { in: fixture.userIds } } });
}

function authHeaders(userId, role = 'CUSTOMER') {
  return {
    authorization: `Bearer ${jwt.sign({ role }, testSecret, {
      algorithm: 'HS256',
      subject: userId,
      expiresIn: '5m',
    })}`,
    connection: 'close',
    'content-type': 'application/json',
  };
}

function checkoutBody(addressId, productId, { idempotencyKey = randomUUID(), quantity = 1 } = {}) {
  return {
    addressId,
    idempotencyKey,
    items: [{ productId: productId.toString(), quantity }],
  };
}

async function addHouseholdBasket(fixtureData, quantity = 2) {
  const household = await prisma.household.create({
    data: {
      name: `Razorpay Household ${randomUUID()}`,
      joinCode: `RZ-${randomUUID().slice(0, 8).toUpperCase()}`,
      createdBy: fixtureData.users[0].id,
    },
  });
  fixtureData.fixture.householdIds.push(household.id);
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: fixtureData.users[0].id, memberRole: 'owner' },
  });
  await prisma.sharedBasketItem.create({
    data: { householdId: household.id, productId: fixtureData.product.id, quantity, addedBy: fixtureData.users[0].id },
  });
  return household;
}

async function withApi(gateway, callback, database = prisma, { onRequest } = {}) {
  const app = express();
  app.use('/api/payments/razorpay/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
  app.use(express.json());
  if (onRequest) app.use((req, res, next) => { onRequest(req); next(); });
  app.use('/api/payments/razorpay', createRazorpayRouter(database, { gateway, webhookSecret: 'mock_webhook_secret' }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/payments/razorpay`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function databaseWithWebhookOverrides({ create, findUnique, conflictCreate } = {}) {
  const delegate = prisma.razorpayWebhookEvent;
  const eventDelegate = new Proxy(delegate, {
    get(target, property) {
      if (property === 'create' && create) return create;
      if (property === 'findUnique' && findUnique) return findUnique;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const conflictDelegate = new Proxy(prisma.razorpayWebhookEventConflict, {
    get(target, property) {
      if (property === 'create' && conflictCreate) return conflictCreate;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(prisma, {
    get(target, property) {
      if (property === 'razorpayWebhookEvent') return eventDelegate;
      if (property === 'razorpayWebhookEventConflict') return conflictDelegate;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function request(url, userId, body, role = 'CUSTOMER') {
  return fetch(url, {
    method: 'POST',
    headers: authHeaders(userId, role),
    body: JSON.stringify(body),
  });
}

async function createAttempt(baseUrl, data, state, { userIndex = 0, body = null } = {}) {
  const checkout = body ?? checkoutBody(data.addresses[userIndex].id, data.product.id);
  const response = await request(`${baseUrl}/create-order`, data.users[userIndex].id, checkout);
  const payload = await response.json();
  if (response.status !== 201) throw new Error(`Could not create checkout attempt (${response.status}).`);
  const paymentId = `pay_test${state.payments.size + 1}`;
  state.payments.set(paymentId, {
    id: paymentId,
    order_id: payload.data.razorpayOrderId,
    amount: Number(payload.data.amountPaise),
    currency: 'INR',
    status: 'captured',
  });
  return { attempt: payload.data, paymentId, checkout };
}

async function createReservedAttemptWithoutGateway(data, items = [{ productId: data.product.id, quantity: 1 }]) {
  return prisma.$transaction(async (transaction) => {
    const snapshot = [];
    for (const item of items) {
      const productId = BigInt(item.productId);
      const quantity = item.quantity;
      const product = await transaction.product.findUnique({ where: { id: productId } });
      assert.ok(product);
      const reserved = await transaction.product.updateMany({
        where: { id: productId, stockQuantity: { gte: quantity } },
        data: { stockQuantity: { decrement: quantity } },
      });
      assert.equal(reserved.count, 1);
      snapshot.push({
        product_id: productId.toString(),
        product_name: product.name,
        quantity,
        unit_price: product.price.toString(),
      });
    }
    return transaction.razorpayCheckoutAttempt.create({
      data: {
        userId: data.users[0].id,
        idempotencyKey: randomUUID(),
        itemsSnapshot: snapshot,
        addressSnapshot: { recipient_name: data.users[0].fullName },
        totalAmount: '1.00',
        amountPaise: 100n,
        status: 'reserved',
      },
    });
  });
}

function signature(orderId, paymentId) {
  return createHmac('sha256', 'mock_secret_never_returned')
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function verificationBody(attempt, paymentId, overrides = {}) {
  return {
    attemptId: attempt.attemptId,
    razorpayOrderId: attempt.razorpayOrderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: signature(attempt.razorpayOrderId, paymentId),
    ...overrides,
  };
}

async function verify(baseUrl, userId, body, role = 'CUSTOMER') {
  return request(`${baseUrl}/verify`, userId, body, role);
}

async function cancel(baseUrl, userId, attemptId, role = 'CUSTOMER') {
  return request(`${baseUrl}/${attemptId}/cancel`, userId, {}, role);
}

function webhookPayload(eventType, payment, orderId = payment?.order_id) {
  const paymentEntity = payment ? { ...payment } : undefined;
  const payload = {};
  if (paymentEntity) payload.payment = { entity: paymentEntity };
  if (orderId) payload.order = { entity: { id: orderId } };
  return { entity: 'event', account_id: 'acc_test_people_cart', event: eventType, contains: ['payment'], payload };
}

function webhookSignature(rawBody) {
  return createHmac('sha256', 'mock_webhook_secret').update(rawBody).digest('hex');
}

async function sendWebhook(baseUrl, payload, { eventId, signature = null, rawBody = null } = {}) {
  const body = rawBody ?? Buffer.from(JSON.stringify(payload));
  return fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signature === 'missing' ? {} : { 'x-razorpay-signature': signature ?? webhookSignature(body) }),
      ...(eventId === undefined ? {} : { 'x-razorpay-event-id': eventId }),
    },
    body,
  });
}

before(async () => prisma.$connect());
afterEach(async () => {
  await prisma.razorpayWebhookEventConflict.deleteMany();
  await prisma.razorpayWebhookEvent.deleteMany();
});
after(async () => {
  await prisma.$disconnect();
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

test('create-order reserves stock from database prices and creates no People Cart order', async () => {
  const data = await createFixture({ price: '20.25', stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (url) => {
      const body = checkoutBody(data.addresses[0].id, data.product.id, { quantity: 1 });
      const response = await request(`${url}/create-order`, data.users[0].id, body);
      assert.equal(response.status, 201);
      const result = await response.json();
      assert.deepEqual(Object.keys(result.data).sort(), [
        'amountPaise', 'attemptId', 'currency', 'householdId', 'householdName',
        'isGroupOrder', 'keyId', 'razorpayOrderId',
      ].sort());
      assert.equal(result.data.amountPaise, '5025'); // 20.25 plus the 30.00 under-minimum delivery fee.
      assert.equal(result.data.currency, 'INR');
      assert.equal(result.data.keyId, 'rzp_public_test');
      assert.equal(JSON.stringify(result).includes('mock_secret_never_returned'), false);
      assert.equal(state.createCalls.length, 1);
      assert.equal(state.createCalls[0].amount, 5025);
      assert.equal(await prisma.product.findUnique({ where: { id: data.product.id } }).then((row) => row.stockQuantity), 7);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: result.data.attemptId } });
      assert.equal(attempt.status, 'reserved');
      assert.equal(attempt.orderId, null);
      assert.equal(attempt.razorpayOrderId, result.data.razorpayOrderId);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('Razorpay create-order rejects quantity above configured purchase limit without reserving stock', async () => {
  const data = await createFixture({ stock: 20, maxPurchaseQuantity: 5 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (url) => {
      const response = await request(`${url}/create-order`, data.users[0].id, checkoutBody(data.addresses[0].id, data.product.id, { quantity: 6 }));
      assert.equal(response.status, 422);
      assert.equal(await prisma.product.findUnique({ where: { id: data.product.id } }).then((row) => row.stockQuantity), 20);
      assert.equal(await prisma.razorpayCheckoutAttempt.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal(state.createCalls.length, 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('address ownership, product availability, stock, IDs and quantities are enforced', async () => {
  const unavailable = await createFixture({ available: false });
  const shortStock = await createFixture({ stock: 1 });
  const { gateway } = makeGateway();
  try {
    await withApi(gateway, async (url) => {
      const foreignAddress = await request(`${url}/create-order`, unavailable.users[0].id,
        checkoutBody(unavailable.addresses[1].id, unavailable.product.id));
      assert.equal(foreignAddress.status, 404);

      const missingAddress = await request(`${url}/create-order`, unavailable.users[0].id,
        checkoutBody('not-an-address', unavailable.product.id));
      assert.equal(missingAddress.status, 404);

      const invalidId = await request(`${url}/create-order`, unavailable.users[0].id, {
        ...checkoutBody(unavailable.addresses[0].id, unavailable.product.id),
        items: [{ productId: '9223372036854775808', quantity: 1 }],
      });
      assert.equal(invalidId.status, 400);

      const invalidQuantity = await request(`${url}/create-order`, unavailable.users[0].id, {
        ...checkoutBody(unavailable.addresses[0].id, unavailable.product.id),
        items: [{ productId: unavailable.product.id.toString(), quantity: 0 }],
      });
      assert.equal(invalidQuantity.status, 400);

      const unavailableProduct = await request(`${url}/create-order`, unavailable.users[0].id,
        checkoutBody(unavailable.addresses[0].id, unavailable.product.id));
      assert.equal(unavailableProduct.status, 409);

      const insufficient = await request(`${url}/create-order`, shortStock.users[0].id,
        checkoutBody(shortStock.addresses[0].id, shortStock.product.id, { quantity: 2 }));
      assert.equal(insufficient.status, 409);
      assert.equal((await prisma.product.findUnique({ where: { id: shortStock.product.id } })).stockQuantity, 1);
    });
  } finally {
    await cleanup(unavailable.fixture);
    await cleanup(shortStock.fixture);
  }
});

test('Razorpay initiation rejects products from inactive categories like COD', async () => {
  const inactiveCategory = await createFixture({ categoryActive: false });
  const { gateway } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const badCategory = await request(`${base}/create-order`, inactiveCategory.users[0].id,
        checkoutBody(inactiveCategory.addresses[0].id, inactiveCategory.product.id));
      assert.equal(badCategory.status, 409);
    });
  } finally {
    await cleanup(inactiveCategory.fixture);
  }
});

test('same idempotency key returns the same attempt without reserving stock twice', async () => {
  const data = await createFixture({ stock: 5 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (url) => {
      const body = checkoutBody(data.addresses[0].id, data.product.id);
      const first = await request(`${url}/create-order`, data.users[0].id, body);
      const firstData = (await first.json()).data;
      const retry = await request(`${url}/create-order`, data.users[0].id, body);
      const retryData = (await retry.json()).data;
      assert.equal(first.status, 201);
      assert.equal(retry.status, 201);
      assert.equal(retryData.attemptId, firstData.attemptId);
      assert.equal(retryData.razorpayOrderId, firstData.razorpayOrderId);
      assert.equal(state.createCalls.length, 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 4);

      const mismatchedRetry = await request(`${url}/create-order`, data.users[0].id, {
        ...body,
        items: [{ productId: data.product.id.toString(), quantity: 2 }],
      });
      assert.equal(mismatchedRetry.status, 409);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('concurrent requests with one idempotency key create one Razorpay order', async () => {
  const data = await createFixture({ stock: 5 });
  const { gateway, state } = makeGateway({ holdCreate: true });
  try {
    await withApi(gateway, async (url) => {
      const body = checkoutBody(data.addresses[0].id, data.product.id);
      const firstPromise = request(`${url}/create-order`, data.users[0].id, body);
      await state.createStarted.promise;
      const secondPromise = request(`${url}/create-order`, data.users[0].id, body);
      await new Promise((resolve) => setTimeout(resolve, 30));
      state.releaseCreate.resolve();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      const [firstData, secondData] = await Promise.all([first.json(), second.json()]);
      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      assert.equal(firstData.data.attemptId, secondData.data.attemptId);
      assert.equal(firstData.data.razorpayOrderId, secondData.data.razorpayOrderId);
      assert.equal(state.createCalls.length, 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 4);
      assert.equal(await prisma.razorpayCheckoutAttempt.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    state.releaseCreate.resolve();
    await cleanup(data.fixture);
  }
});

test('gateway timeout after acceptance is recovered by its deterministic receipt', async () => {
  const data = await createFixture({ stock: 5 });
  const { gateway, state } = makeGateway({ acceptThenTimeout: true });
  try {
    await withApi(gateway, async (url) => {
      const response = await request(`${url}/create-order`, data.users[0].id,
        checkoutBody(data.addresses[0].id, data.product.id));
      assert.equal(response.status, 201);
      const body = await response.json();
      assert.ok(body.data.razorpayOrderId);
      assert.equal(state.createCalls.length, 1);
      assert.equal(state.orders.size, 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 4);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('Razorpay API failure retains the ambiguous claim and later retry reuses the same attempt', async () => {
  const data = await createFixture({ stock: 5 });
  const { gateway, state } = makeGateway();
  state.createFailure = true;
  try {
    await withApi(gateway, async (url) => {
      const body = checkoutBody(data.addresses[0].id, data.product.id);
      const failed = await request(`${url}/create-order`, data.users[0].id, body);
      assert.equal(failed.status, 502);
      const failure = await failed.json();
      assert.equal(failure.message.includes('private raw response'), false);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({
        where: { userId_idempotencyKey: { userId: data.users[0].id, idempotencyKey: body.idempotencyKey } },
      });
      assert.equal(attempt.status, 'reserved');
      assert.equal(attempt.razorpayOrderId, null);
      assert.ok(attempt.gatewayOrderClaimToken);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 4);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);

      state.createFailure = false;
      const createRequest = state.createCalls[0];
      state.orders.set(createRequest.receipt, {
        id: 'order_delayed_receipt_recovery',
        entity: 'order',
        receipt: createRequest.receipt,
        amount: createRequest.amount,
        currency: createRequest.currency,
        status: 'created',
      });
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { gatewayOrderClaimExpiresAt: new Date(Date.now() - 1_000) },
      });
      const retry = await request(`${url}/create-order`, data.users[0].id, body);
      assert.equal(retry.status, 201);
      assert.equal((await retry.json()).data.attemptId, attempt.id);
      assert.equal(state.orders.size, 1);
      assert.equal(state.createCalls.length, 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 4);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('verification enforces authentication, ownership, order ID, signature, payment order, amount and currency', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const { attempt, paymentId } = await createAttempt(base, data, state);
      const body = verificationBody(attempt, paymentId);
      // The JWT claims ADMIN while this persisted account is CUSTOMER, so authentication rejects the role mismatch.
      assert.equal((await request(`${base}/verify`, data.users[0].id, body, 'ADMIN')).status, 401);
      assert.equal((await fetch(`${base}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
      assert.equal((await verify(base, data.users[1].id, body)).status, 404);
      assert.equal((await verify(base, data.users[0].id, { ...body, razorpayOrderId: 'order_wrong' })).status, 400);
      assert.equal((await verify(base, data.users[0].id, { ...body, razorpaySignature: 'a'.repeat(64) })).status, 400);

      state.payments.get(paymentId).order_id = 'order_other';
      assert.equal((await verify(base, data.users[0].id, body)).status, 400);
      state.payments.get(paymentId).order_id = attempt.razorpayOrderId;
      state.payments.get(paymentId).amount++;
      assert.equal((await verify(base, data.users[0].id, body)).status, 400);
      state.payments.get(paymentId).amount--;
      state.payments.get(paymentId).currency = 'USD';
      assert.equal((await verify(base, data.users[0].id, body)).status, 400);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('failed payment is rejected and authorized payment is captured then confirmed', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const failed = await createAttempt(base, data, state);
      state.payments.get(failed.paymentId).status = 'failed';
      assert.equal((await verify(base, data.users[0].id, verificationBody(failed.attempt, failed.paymentId))).status, 409);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);

      const authorized = await createAttempt(base, data, state);
      state.payments.get(authorized.paymentId).status = 'authorized';
      const response = await verify(base, data.users[0].id, verificationBody(authorized.attempt, authorized.paymentId));
      assert.equal(response.status, 200);
      assert.equal(state.captureCalls.length, 1);
      assert.equal(state.captureCalls[0].amount, Number(authorized.attempt.amountPaise));
      const payload = await response.json();
      assert.equal(payload.data.order.paymentStatus, 'paid');
      assert.equal(payload.data.order.paymentMethod, 'razorpay');
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('a durable capture claim serializes concurrent authorized verification requests', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway({ holdCapture: true });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.get(created.paymentId).status = 'authorized';
      const body = verificationBody(created.attempt, created.paymentId);
      const firstPromise = verify(base, data.users[0].id, body);
      await state.captureStarted.promise;
      const second = await verify(base, data.users[0].id, body);
      assert.equal(second.status, 409);
      state.releaseCapture.resolve();
      const first = await firstPromise;
      assert.equal(first.status, 200);
      assert.equal(state.captureCalls.length, 1);
    });
  } finally {
    state.releaseCapture.resolve();
    await cleanup(data.fixture);
  }
});

test('an expired capture lease is reclaimed after a process crash before capture', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.get(created.paymentId).status = 'authorized';
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: created.attempt.attemptId },
        data: {
          captureClaimToken: randomUUID(),
          captureClaimExpiresAt: new Date(Date.now() - 1_000),
        },
      });
      const result = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(result.status, 200);
      assert.equal(state.captureCalls.length, 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('retry after gateway capture response ambiguity observes captured state and does not capture again', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway({ failFetchAfterCaptureOnce: true });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.get(created.paymentId).status = 'authorized';
      const body = verificationBody(created.attempt, created.paymentId);
      const uncertain = await verify(base, data.users[0].id, body);
      assert.equal(uncertain.status, 502);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.ok(attempt.captureClaimToken);
      assert.equal(attempt.razorpayPaymentId, null);

      const recovered = await verify(base, data.users[0].id, body);
      assert.equal(recovered.status, 200);
      assert.equal(state.captureCalls.length, 1);
      const finalized = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(finalized.captureClaimToken, null);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('captured payment finalizes once and same-payment retries return the same order', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const body = verificationBody(created.attempt, created.paymentId);
      const first = await verify(base, data.users[0].id, body);
      const firstPayload = await first.json();
      assert.equal(first.status, 200);
      assert.equal(firstPayload.data.order.totalAmount, '50.25');
      const retry = await verify(base, data.users[0].id, body);
      const retryPayload = await retry.json();
      assert.equal(retry.status, 200);
      assert.equal(retryPayload.data.order.id, firstPayload.data.order.id);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      const order = await prisma.order.findFirst({ where: { userId: data.users[0].id }, include: { items: true } });
      assert.equal(order.items.length, 1);
      assert.equal(order.items[0].productId, data.product.id);
      assert.equal(order.deliveryAddressSnapshot.id, data.addresses[0].id);

      const otherPaymentId = 'pay_other';
      state.payments.set(otherPaymentId, { ...state.payments.get(created.paymentId), id: otherPaymentId });
      const different = await verify(base, data.users[0].id, verificationBody(created.attempt, otherPaymentId));
      assert.equal(different.status, 409);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      const storedAttempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.ok(Array.isArray(storedAttempt.reconciliationData));
      assert.equal(storedAttempt.reconciliationData.at(-1).type, 'different_captured_payment');
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('group checkout snapshots the PostgreSQL household basket and clears unchanged rows only after finalization', async () => {
  const data = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(data, 2);
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const body = {
        addressId: data.addresses[0].id,
        idempotencyKey: randomUUID(),
        householdId: household.id.toString(),
      };
      const created = await request(`${base}/create-order`, data.users[0].id, body);
      assert.equal(created.status, 201);
      const createdData = (await created.json()).data;
      assert.equal(createdData.isGroupOrder, true);
      assert.equal(createdData.householdId, household.id.toString());
      assert.equal(createdData.householdName, household.name);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 6);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: createdData.attemptId } });
      assert.equal(attempt.householdId, household.id);
      assert.equal(attempt.householdName, household.name);
      assert.equal(attempt.itemsSnapshot[0].quantity, 2);

      const paymentId = `pay_group${state.payments.size + 1}`;
      state.payments.set(paymentId, {
        id: paymentId,
        order_id: createdData.razorpayOrderId,
        amount: Number(createdData.amountPaise),
        currency: 'INR',
        status: 'captured',
      });
      const completed = await verify(base, data.users[0].id, verificationBody(createdData, paymentId));
      assert.equal(completed.status, 200);
      const response = (await completed.json()).data.order;
      assert.equal(response.isGroupOrder, true);
      assert.equal(response.householdId, household.id.toString());
      assert.equal(response.householdName, household.name);
      const order = await prisma.order.findUnique({ where: { id: BigInt(response.id) }, include: { items: true } });
      assert.equal(order.householdId, household.id);
      assert.equal(order.householdName, household.name);
      assert.equal(order.items[0].quantity, 2);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('group checkout requires membership, rejects client items and keeps basket on failed payment', async () => {
  const data = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(data, 1);
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const baseBody = { addressId: data.addresses[1].id, idempotencyKey: randomUUID(), householdId: household.id.toString() };
      const foreign = await request(`${base}/create-order`, data.users[1].id, baseBody);
      assert.equal(foreign.status, 404);
      const clientItems = await request(`${base}/create-order`, data.users[0].id, {
        ...baseBody,
        addressId: data.addresses[0].id,
        items: [{ productId: data.product.id.toString(), quantity: 10 }],
      });
      assert.equal(clientItems.status, 400);

      const response = await request(`${base}/create-order`, data.users[0].id, {
        ...baseBody,
        addressId: data.addresses[0].id,
        idempotencyKey: randomUUID(),
      });
      const payload = (await response.json()).data;
      assert.equal(response.status, 201);
      const paymentId = `pay_failedgroup${state.payments.size + 1}`;
      state.payments.set(paymentId, {
        id: paymentId,
        order_id: payload.razorpayOrderId,
        amount: Number(payload.amountPaise),
        currency: 'INR',
        status: 'failed',
      });
      const failed = await verify(base, data.users[0].id, verificationBody(payload, paymentId));
      assert.equal(failed.status, 409);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 1);
      assert.equal(await prisma.order.count({ where: { householdId: household.id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('concurrent verification requests create exactly one order', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const body = verificationBody(created.attempt, created.paymentId);
      const results = await Promise.all([
        verify(base, data.users[0].id, body),
        verify(base, data.users[0].id, body),
      ]);
      assert.deepEqual(results.map((response) => response.status), [200, 200]);
      const payloads = await Promise.all(results.map((response) => response.json()));
      assert.equal(payloads[0].data.order.id, payloads[1].data.order.id);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('PostgreSQL rolls back order and items after injected mid-finalization failure; same payment retry recovers', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  let injectFailure = true;
  function wrapTransaction(transaction) {
    return new Proxy(transaction, {
      get(target, property) {
        if (property === 'razorpayCheckoutAttempt') {
          const model = target.razorpayCheckoutAttempt;
          return new Proxy(model, {
            get(delegate, method) {
              if (method === 'update') {
                return async (args) => {
                  if (injectFailure && args?.data?.status === 'completed') {
                    injectFailure = false;
                    throw new Error('injected failure after order and item inserts');
                  }
                  return delegate.update(args);
                };
              }
              const value = Reflect.get(delegate, method, delegate);
              return typeof value === 'function' ? value.bind(delegate) : value;
            },
          });
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  const database = new Proxy(prisma, {
    get(target, property) {
      if (property === '$transaction') {
        return (callback, options) => target.$transaction(
          (transaction) => callback(wrapTransaction(transaction)),
          options,
        );
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.get(created.paymentId).status = 'authorized';
      const body = verificationBody(created.attempt, created.paymentId);
      const failed = await verify(base, data.users[0].id, body);
      assert.equal(failed.status, 500);
      const persisted = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(persisted.razorpayPaymentId, created.paymentId);
      assert.equal(persisted.status, 'reserved');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal(await prisma.orderItem.count({ where: { order: { userId: data.users[0].id } } }), 0);

      const recovered = await verify(base, data.users[0].id, body);
      assert.equal(recovered.status, 200);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    }, database);
  } finally {
    await cleanup(data.fixture);
  }
});

test('expired reserved attempts cannot be reused, authorized payments are not captured, and late captures can finalize', async () => {
  const data = await createFixture();
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: created.attempt.attemptId },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const retryStart = await request(`${base}/create-order`, data.users[0].id, created.checkout);
      assert.equal(retryStart.status, 409);

      state.payments.get(created.paymentId).status = 'authorized';
      const authorized = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(authorized.status, 409);
      assert.equal(state.captureCalls.length, 0);
      assert.equal(await prisma.product.findUnique({ where: { id: data.product.id } }).then((row) => row.stockQuantity), 7);

      state.payments.get(created.paymentId).status = 'captured';
      const lateCaptured = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(lateCaptured.status, 200);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('customer cancellation retains stock for an unpaid gateway order and preserves group basket', async () => {
  const data = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(data, 2);
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const body = { addressId: data.addresses[0].id, idempotencyKey: randomUUID(), householdId: household.id.toString() };
      const createdResponse = await request(`${base}/create-order`, data.users[0].id, body);
      const created = (await createdResponse.json()).data;
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attemptId } });
      state.payments.clear();

      assert.equal((await cancel(base, data.users[1].id, attempt.id)).status, 404);
      const cancelled = await cancel(base, data.users[0].id, attempt.id);
      assert.equal(cancelled.status, 409);
      assert.match((await cancelled.json()).message, /may still accept payment/i);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 6);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 1);
      const held = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(held.status, 'reserved');
      assert.equal(held.reconciliationOutcome, 'manual_review_gateway_order_still_payable');
      assert.ok(held.reconciliationNextAt);

      const repeated = await cancel(base, data.users[0].id, attempt.id);
      assert.equal(repeated.status, 409);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 6);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('cancellation finalizes captured payment, retains authorized/unknown reservations, and rejects completed attempts', async () => {
  const capturedData = await createFixture({ stock: 8 });
  const authorizedData = await createFixture({ stock: 8 });
  const unknownData = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const captured = await createAttempt(base, capturedData, state);
      const captureResponse = await cancel(base, capturedData.users[0].id, captured.attempt.attemptId);
      assert.equal(captureResponse.status, 200);
      assert.equal((await captureResponse.json()).data.status, 'completed');
      assert.equal((await prisma.product.findUnique({ where: { id: capturedData.product.id } })).stockQuantity, 7);
      assert.equal((await cancel(base, capturedData.users[0].id, captured.attempt.attemptId)).status, 409);

      const authorized = await createAttempt(base, authorizedData, state);
      state.payments.get(authorized.paymentId).status = 'authorized';
      const pending = await cancel(base, authorizedData.users[0].id, authorized.attempt.attemptId);
      assert.equal(pending.status, 409);
      assert.equal((await prisma.product.findUnique({ where: { id: authorizedData.product.id } })).stockQuantity, 7);
      assert.equal(await prisma.order.count({ where: { userId: authorizedData.users[0].id } }), 0);

      const unknown = await createAttempt(base, unknownData, state);
      state.failPaymentList = true;
      const uncertain = await cancel(base, unknownData.users[0].id, unknown.attempt.attemptId);
      state.failPaymentList = false;
      assert.equal(uncertain.status, 502);
      assert.equal((await prisma.product.findUnique({ where: { id: unknownData.product.id } })).stockQuantity, 7);
      const uncertainAttempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: unknown.attempt.attemptId } });
      assert.equal(uncertainAttempt.status, 'reserved');
      assert.equal(uncertainAttempt.reconciliationOutcome, 'gateway_state_lookup_failed');
    });
  } finally {
    await cleanup(capturedData.fixture);
    await cleanup(authorizedData.fixture);
    await cleanup(unknownData.fixture);
  }
});

test('expired-attempt worker retains unpaid or failed gateway orders for review and preserves group baskets', async () => {
  const unpaid = await createFixture({ stock: 8 });
  const failed = await createFixture({ stock: 8 });
  const group = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(group, 2);
  const { gateway, state } = makeGateway();
  const worker = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const unpaidAttempt = await createAttempt(base, unpaid, state);
      state.payments.delete(unpaidAttempt.paymentId);
      await prisma.razorpayCheckoutAttempt.update({ where: { id: unpaidAttempt.attempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const failedAttempt = await createAttempt(base, failed, state);
      state.payments.get(failedAttempt.paymentId).status = 'failed';
      await prisma.razorpayCheckoutAttempt.update({ where: { id: failedAttempt.attempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const groupAttemptResponse = await request(`${base}/create-order`, group.users[0].id, {
        addressId: group.addresses[0].id,
        idempotencyKey: randomUUID(),
        householdId: household.id.toString(),
      });
      const groupAttempt = (await groupAttemptResponse.json()).data;
      state.payments.delete([...state.payments.keys()].at(-1));
      await prisma.razorpayCheckoutAttempt.update({ where: { id: groupAttempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const result = await worker.reconcileExpiredAttempts({ limit: 10 });
      assert.equal(result.released, 0);
      assert.equal(result.waiting, 3);
      assert.equal((await prisma.product.findUnique({ where: { id: unpaid.product.id } })).stockQuantity, 7);
      assert.equal((await prisma.product.findUnique({ where: { id: failed.product.id } })).stockQuantity, 7);
      assert.equal((await prisma.product.findUnique({ where: { id: group.product.id } })).stockQuantity, 6);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 1);

      const unresolved = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: unpaidAttempt.attempt.attemptId } });
      assert.equal(unresolved.status, 'reserved');
      assert.equal(unresolved.reconciliationOutcome, 'manual_review_gateway_order_still_payable');
      assert.ok(unresolved.reconciliationNextAt);

      const secondRun = await worker.reconcileExpiredAttempts({ limit: 10 });
      assert.equal(secondRun.checked, 0);
      assert.equal((await prisma.product.findUnique({ where: { id: unpaid.product.id } })).stockQuantity, 7);
    });
  } finally {
    await cleanup(unpaid.fixture);
    await cleanup(failed.fixture);
    await cleanup(group.fixture);
  }
});

test('expired captured and authorized payments are finalized while unpaid orders remain reserved', async () => {
  const captured = await createFixture({ stock: 8 });
  const authorized = await createFixture({ stock: 8 });
  const concurrent = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const workerA = createRazorpayController(prisma, { gateway });
  const workerB = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const cap = await createAttempt(base, captured, state);
      await prisma.razorpayCheckoutAttempt.update({ where: { id: cap.attempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const auth = await createAttempt(base, authorized, state);
      state.payments.get(auth.paymentId).status = 'authorized';
      await prisma.razorpayCheckoutAttempt.update({ where: { id: auth.attempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });

      const row = await createAttempt(base, concurrent, state);
      state.payments.delete(row.paymentId);
      await prisma.razorpayCheckoutAttempt.update({ where: { id: row.attempt.attemptId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const [a, b] = await Promise.all([
        workerA.reconcileExpiredAttempts({ limit: 10 }),
        workerB.reconcileExpiredAttempts({ limit: 10 }),
      ]);
      assert.equal(a.finalized + b.finalized, 2);
      assert.equal(a.released + b.released, 0);
      assert.equal(a.waiting + b.waiting, 1);
      assert.equal((await prisma.order.count({ where: { userId: captured.users[0].id } })), 1);
      assert.equal((await prisma.order.count({ where: { userId: authorized.users[0].id } })), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: concurrent.product.id } })).stockQuantity, 7);
      assert.equal(state.captureCalls.length, 1);
    });
  } finally {
    await cleanup(captured.fixture);
    await cleanup(authorized.fixture);
    await cleanup(concurrent.fixture);
  }
});

test('cancellation racing with reconciliation is safe and ambiguous gateway-order creation is never recreated or released', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ acceptThenTimeout: true });
  const worker = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const body = checkoutBody(data.addresses[0].id, data.product.id);
      const response = await request(`${base}/create-order`, data.users[0].id, body);
      assert.equal(response.status, 201); // receipt lookup recovered the accepted gateway order
      const created = (await response.json()).data;
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attemptId } });
      state.payments.clear();
      await prisma.razorpayCheckoutAttempt.update({ where: { id: attempt.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const [cancelResult, workerResult] = await Promise.all([
        cancel(base, data.users[0].id, attempt.id),
        worker.reconcileExpiredAttempts({ limit: 10 }),
      ]);
      assert.equal(cancelResult.status, 409);
      assert.equal(workerResult.released, 0);
      const heldAttempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(heldAttempt.status, 'reserved');
      assert.equal(heldAttempt.reconciliationOutcome, 'manual_review_gateway_order_still_payable');
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);

      const ambiguousData = await createFixture({ stock: 8 });
      // Separate API instance is unnecessary; create an attempt whose gateway
      // create succeeds remotely but whose receipt query is temporarily empty.
      state.hideReceipt = true;
      const ambiguousBody = checkoutBody(ambiguousData.addresses[0].id, ambiguousData.product.id);
      const ambiguousResponse = await request(`${base}/create-order`, ambiguousData.users[0].id, ambiguousBody);
      assert.equal(ambiguousResponse.status, 502);
      const ambiguousAttempt = await prisma.razorpayCheckoutAttempt.findUnique({
        where: { userId_idempotencyKey: { userId: ambiguousData.users[0].id, idempotencyKey: ambiguousBody.idempotencyKey } },
      });
      await prisma.razorpayCheckoutAttempt.update({ where: { id: ambiguousAttempt.id }, data: { gatewayOrderClaimExpiresAt: new Date(Date.now() - 1000) } });
      const createCount = state.createCalls.length;
      const cancelResponse = await cancel(base, ambiguousData.users[0].id, ambiguousAttempt.id);
      assert.equal(cancelResponse.status, 502);
      assert.equal(state.createCalls.length, createCount);
      assert.equal((await prisma.product.findUnique({ where: { id: ambiguousData.product.id } })).stockQuantity, 7);
      const unresolved = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: ambiguousAttempt.id } });
      assert.equal(unresolved.status, 'reserved');
      assert.equal(unresolved.reconciliationOutcome, 'gateway_order_receipt_not_found_after_expired_claim');
      assert.ok(unresolved.reconciliationNextAt);
      await cleanup(ambiguousData.fixture);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('payment appearing after the empty gateway snapshot is retained then finalized exactly once', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ holdPaymentList: true });
  const worker = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.delete(created.paymentId);
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: created.attempt.attemptId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });

      const firstRunPromise = worker.reconcileExpiredAttempts({ limit: 1 });
      await state.paymentListStarted.promise;
      // The gateway response now in flight contains the earlier empty snapshot.
      state.payments.set(created.paymentId, {
        id: created.paymentId,
        order_id: created.attempt.razorpayOrderId,
        amount: Number(created.attempt.amountPaise),
        currency: 'INR',
        status: 'captured',
      });
      const order = [...state.orders.values()].find((entry) => entry.id === created.attempt.razorpayOrderId);
      order.status = 'paid';
      state.releasePaymentList.resolve();

      const firstRun = await firstRunPromise;
      assert.equal(firstRun.released, 0);
      assert.equal(firstRun.waiting, 1);
      let attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(attempt.status, 'reserved');
      assert.equal(attempt.reconciliationOutcome, 'manual_review_gateway_order_still_payable');
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);

      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { reconciliationNextAt: new Date(Date.now() - 1) },
      });
      state.holdPaymentList = false;
      const recovered = await worker.reconcileExpiredAttempts({ limit: 1 });
      assert.equal(recovered.finalized, 1);
      const verified = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(verified.status, 200);
      attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(attempt.status, 'completed');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal(await prisma.product.findUnique({ where: { id: data.product.id } }).then((row) => row.stockQuantity), 7);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('missing reserved product aborts and rolls back every stock restoration', async () => {
  const data = await createFixture({ stock: 8 });
  let missingProductId;
  const { gateway, state } = makeGateway();
  const worker = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const laterProduct = await prisma.product.create({
        data: {
          name: `Razorpay Missing Product ${randomUUID()}`,
          price: '5.00',
          stockQuantity: 5,
          isAvailable: true,
          categoryId: data.fixture.categoryId,
        },
      });
      missingProductId = laterProduct.id;
      const attempt = await createReservedAttemptWithoutGateway(data, [
        { productId: data.product.id, quantity: 1 },
        { productId: laterProduct.id, quantity: 1 },
      ]);
      await prisma.product.delete({ where: { id: laterProduct.id } });
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });

      const result = await worker.reconcileExpiredAttempts({ limit: 1 });
      assert.equal(result.released, 0);
      assert.equal(result.waiting, 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
      const persisted = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(persisted.status, 'reserved');
      assert.equal(persisted.reconciliationOutcome, 'worker_error');
      assert.ok(persisted.reconciliationNextAt);
    });
  } finally {
    if (missingProductId) await prisma.product.deleteMany({ where: { id: missingProductId } });
    await cleanup(data.fixture);
  }
});

test('expired ambiguous gateway-order claim recovers the deterministic receipt without creating another order', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ acceptThenTimeout: true });
  try {
    await withApi(gateway, async (base) => {
      state.hideReceipt = true;
      const body = checkoutBody(data.addresses[0].id, data.product.id);
      const response = await request(`${base}/create-order`, data.users[0].id, body);
      assert.equal(response.status, 502);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({
        where: { userId_idempotencyKey: { userId: data.users[0].id, idempotencyKey: body.idempotencyKey } },
      });
      assert.ok(attempt.gatewayOrderClaimToken);
      const originalCreateCount = state.createCalls.length;
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { gatewayOrderClaimExpiresAt: new Date(Date.now() - 1_000) },
      });
      const unresolvedRetry = await request(`${base}/create-order`, data.users[0].id, body);
      assert.equal(unresolvedRetry.status, 502);
      assert.equal(state.createCalls.length, originalCreateCount);
      let stored = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(stored.reconciliationOutcome, 'gateway_order_receipt_not_found_after_expired_claim');
      assert.ok(stored.reconciliationLastCheckedAt);
      assert.ok(stored.reconciliationNextAt);
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { gatewayOrderClaimExpiresAt: new Date(Date.now() - 1_000) },
      });
      state.hideReceipt = false;

      const recoveredRetry = await request(`${base}/create-order`, data.users[0].id, body);
      assert.equal(recoveredRetry.status, 201);
      const responseBody = await recoveredRetry.json();
      assert.equal(state.createCalls.length, originalCreateCount);
      const recoveredOrder = [...state.orders.values()][0];
      assert.equal(responseBody.data.razorpayOrderId, recoveredOrder.id);
      stored = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(stored.razorpayOrderId, recoveredOrder.id);
      assert.equal(stored.gatewayOrderClaimToken, null);
      assert.equal(stored.status, 'reserved');
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('legacy cleared claim is treated as ambiguous when its creation marker exists', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  state.hideReceipt = true;
  const worker = createRazorpayController(prisma, { gateway });
  try {
    const attempt = await createReservedAttemptWithoutGateway(data);
    await prisma.razorpayCheckoutAttempt.update({
      where: { id: attempt.id },
      data: {
        gatewayOrderCreationStartedAt: new Date(),
        expiresAt: new Date(Date.now() - 1_000),
      },
    });
    const result = await worker.reconcileExpiredAttempts({ limit: 1 });
    assert.equal(result.released, 0);
    assert.equal(result.waiting, 1);
    const stored = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
    assert.equal(stored.status, 'reserved');
    assert.equal(stored.reconciliationOutcome, 'gateway_order_receipt_not_found_after_expired_claim');
    assert.ok(stored.reconciliationNextAt);
    assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
  } finally {
    await cleanup(data.fixture);
  }
});

test('cancellation racing stock release restores a no-order reservation only once', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const worker = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const attempt = await createReservedAttemptWithoutGateway(data);
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: attempt.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      state.holdReceiptLookup = true;
      const workerPromise = worker.reconcileExpiredAttempts({ limit: 1 });
      await state.receiptLookupStarted.promise;
      const cancelResult = await cancel(base, data.users[0].id, attempt.id);
      assert.equal(cancelResult.status, 409); // worker holds the durable reconciliation claim
      state.releaseReceiptLookup.resolve();
      const workerResult = await workerPromise;
      assert.equal(workerResult.released, 1);
      const repeatedCancel = await cancel(base, data.users[0].id, attempt.id);
      assert.equal(repeatedCancel.status, 200);
      const finalAttempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(finalAttempt.status, 'released');
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 8);
    });
  } finally {
    state.releaseReceiptLookup.resolve();
    await cleanup(data.fixture);
  }
});

test('cancellation claim acquired first makes the worker skip a group reservation before one stock release', async () => {
  const data = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(data, 2);
  const { gateway, state } = makeGateway();
  const worker = createRazorpayController(prisma, { gateway });
  const quantity = 2;
  try {
    await withApi(gateway, async (base) => {
      const basketItem = await prisma.sharedBasketItem.findFirst({ where: { householdId: household.id } });
      assert.ok(basketItem);
      const attempt = await prisma.$transaction(async (transaction) => {
        const reserved = await transaction.product.updateMany({
          where: { id: data.product.id, stockQuantity: { gte: quantity } },
          data: { stockQuantity: { decrement: quantity } },
        });
        assert.equal(reserved.count, 1);
        return transaction.razorpayCheckoutAttempt.create({
          data: {
            userId: data.users[0].id,
            idempotencyKey: randomUUID(),
            itemsSnapshot: [{
              product_id: data.product.id.toString(),
              product_name: data.product.name,
              quantity,
              unit_price: data.product.price.toString(),
              shared_basket_item_id: basketItem.id.toString(),
            }],
            addressSnapshot: { recipient_name: data.users[0].fullName },
            totalAmount: '40.50',
            amountPaise: 4050n,
            status: 'reserved',
            householdId: household.id,
            householdName: household.name,
            expiresAt: new Date(Date.now() - 1_000),
          },
        });
      });
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 6);

      // The cancellation has acquired its durable reconciliation claim before
      // entering the receipt lookup, where this barrier holds it in place.
      state.holdReceiptLookup = true;
      const cancelPromise = cancel(base, data.users[0].id, attempt.id);
      await state.receiptLookupStarted.promise;
      const claimed = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.ok(claimed.reconciliationClaimToken);
      assert.ok(claimed.reconciliationClaimExpiresAt > new Date());

      const workerResult = await worker.reconcileExpiredAttempts({ limit: 1 });
      assert.equal(workerResult.checked, 0);
      assert.equal(workerResult.released, 0);
      assert.equal((await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } })).status, 'reserved');
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 6);

      state.releaseReceiptLookup.resolve();
      const cancelResponse = await cancelPromise;
      assert.equal(cancelResponse.status, 200);
      assert.equal((await cancelResponse.json()).data.status, 'released');

      const finalAttempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: attempt.id } });
      assert.equal(finalAttempt.status, 'released');
      assert.equal(finalAttempt.reconciliationClaimToken, null);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 8);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal(await prisma.sharedBasketItem.count({ where: { id: basketItem.id, householdId: household.id, quantity } }), 1);
    });
  } finally {
    state.releaseReceiptLookup.resolve();
    await cleanup(data.fixture);
  }
});

test('second worker skips a row while the first worker holds its PostgreSQL claim', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ holdPaymentList: true });
  const workerA = createRazorpayController(prisma, { gateway });
  const workerB = createRazorpayController(prisma, { gateway });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      state.payments.delete(created.paymentId);
      await prisma.razorpayCheckoutAttempt.update({
        where: { id: created.attempt.attemptId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      const firstPromise = workerA.reconcileExpiredAttempts({ limit: 1 });
      await state.paymentListStarted.promise;
      const second = await workerB.reconcileExpiredAttempts({ limit: 1 });
      assert.equal(second.checked, 0);
      state.releasePaymentList.resolve();
      const first = await firstPromise;
      assert.equal(first.checked, 1);
      assert.equal(first.waiting, 1);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    state.releasePaymentList.resolve();
    await cleanup(data.fixture);
  }
});

test('webhook intake verifies exact raw bytes, rejects unsigned input, and deduplicates only by Razorpay event ID', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const payload = webhookPayload('payment.captured', state.payments.get(created.paymentId));
      const rawBody = Buffer.from(JSON.stringify(payload, null, 2));
      assert.equal((await sendWebhook(base, payload, { rawBody, signature: '0'.repeat(64) })).status, 400);
      assert.equal((await sendWebhook(base, payload, { rawBody, signature: 'missing' })).status, 400);
      assert.equal((await sendWebhook(base, payload, { rawBody, signature: 'z'.repeat(64) })).status, 400);
      assert.equal((await sendWebhook(base, {}, { rawBody: Buffer.from('{ malformed json') })).status, 400);
      assert.equal(await prisma.razorpayWebhookEvent.count(), 0);

      const eventId = `evt_${randomUUID().replaceAll('-', '')}`;
      const accepted = await sendWebhook(base, payload, { rawBody, eventId });
      assert.equal(accepted.status, 202);
      const duplicate = await sendWebhook(base, payload, { rawBody, eventId });
      assert.equal(duplicate.status, 200);
      assert.equal((await duplicate.json()).data.duplicate, true);
      assert.equal(await prisma.razorpayWebhookEvent.count({ where: { eventId } }), 1);
      const conflictingPayload = { ...payload, event: 'payment.failed' };
      assert.equal((await sendWebhook(base, conflictingPayload, { eventId })).status, 409);

      // No event ID means no invented dedupe key: both signed deliveries are
      // durably stored and their payment finalization remains idempotent.
      assert.equal((await sendWebhook(base, payload, { rawBody })).status, 202);
      assert.equal((await sendWebhook(base, payload, { rawBody })).status, 202);
      assert.equal(await prisma.razorpayWebhookEvent.count(), 3);
      const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
      const processed = await processor.processBatch({ limit: 10 });
      assert.equal(processed.processed, 3);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('event ID digest conflicts are durably recorded once and never processed', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const eventId = `evt_conflict_${randomUUID()}`;
      const originalPayload = webhookPayload('payment.captured', state.payments.get(created.paymentId));
      const originalBody = Buffer.from(JSON.stringify(originalPayload));
      assert.equal((await sendWebhook(base, originalPayload, { eventId, rawBody: originalBody })).status, 202);

      const conflictingPayload = webhookPayload('payment.failed', state.payments.get(created.paymentId));
      const conflictingBody = Buffer.from(JSON.stringify(conflictingPayload));
      assert.equal((await sendWebhook(base, conflictingPayload, { eventId, rawBody: conflictingBody })).status, 409);
      assert.equal((await sendWebhook(base, conflictingPayload, { eventId, rawBody: conflictingBody })).status, 409);

      const original = await prisma.razorpayWebhookEvent.findUnique({ where: { eventId } });
      const conflicts = await prisma.razorpayWebhookEventConflict.findMany({ where: { eventId } });
      assert.equal(original.rawBodySha256, createHash('sha256').update(originalBody).digest('hex'));
      assert.equal(original.eventType, 'payment.captured');
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].originalDigest, original.rawBodySha256);
      assert.equal(conflicts[0].conflictingDigest, createHash('sha256').update(conflictingBody).digest('hex'));
      assert.ok(conflicts[0].receivedAt instanceof Date);

      const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
      assert.equal((await processor.processBatch({ limit: 10 })).processed, 1);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal(await prisma.razorpayWebhookEventConflict.count({ where: { eventId } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('webhook intake and duplicate-resolution database failures return generic 503 responses', async () => {
  const { gateway, state } = makeGateway();
  const rawBody = Buffer.from(JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: { id: 'pay_dbfail', order_id: 'order_dbfail' } } } }));
  const payload = JSON.parse(rawBody.toString('utf8'));
  try {
    const insertionFailureDb = databaseWithWebhookOverrides({
      create: async () => { throw Object.assign(new Error('private database text'), { code: 'P1001' }); },
    });
    await withApi(gateway, async (base) => {
      const response = await sendWebhook(base, payload, { rawBody, eventId: `evt_insert_fail_${randomUUID()}` });
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /private database text|stack|Prisma/i);
    }, insertionFailureDb);

    const eventId = `evt_lookup_fail_${randomUUID()}`;
    const realCreate = prisma.razorpayWebhookEvent.create.bind(prisma.razorpayWebhookEvent);
    const lookupFailureDb = databaseWithWebhookOverrides({
      create: async (args) => {
        if (args.data.eventId === eventId) throw Object.assign(new Error('unique conflict'), { code: 'P2002' });
        return realCreate(args);
      },
      findUnique: async () => { throw Object.assign(new Error('private lookup failure'), { code: 'P1001' }); },
    });
    await withApi(gateway, async (base) => {
      const response = await sendWebhook(base, payload, { rawBody, eventId });
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /private lookup failure|stack|Prisma/i);
    }, lookupFailureDb);
  } finally {
    await prisma.razorpayWebhookEvent.deleteMany({ where: { eventId: { startsWith: 'evt_lookup_fail_' } } });
  }
});

test('captured webhook arriving before Flutter verification finalizes exactly one People Cart order', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const payload = webhookPayload('payment.captured', state.payments.get(created.paymentId));
      const eventId = `evt_${randomUUID()}`;
      assert.equal((await sendWebhook(base, payload, { eventId })).status, 202);
      const processed = await processor.processBatch({ limit: 10 });
      assert.equal(processed.processed, 1);
      const orderCount = await prisma.order.count({ where: { userId: data.users[0].id } });
      assert.equal(orderCount, 1);
      const duplicateAfterProcessing = await sendWebhook(base, payload, { eventId });
      assert.equal(duplicateAfterProcessing.status, 200);
      assert.equal((await processor.processBatch({ limit: 10 })).claimed, 0);

      const flutterRetry = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(flutterRetry.status, 200);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(attempt.status, 'completed');
      assert.equal(attempt.razorpayPaymentId, created.paymentId);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('Flutter verification completing first makes a later captured webhook an idempotent no-op', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const flutter = await verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      assert.equal(flutter.status, 200, await flutter.text());
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);

      const payload = webhookPayload('payment.captured', state.payments.get(created.paymentId));
      assert.equal((await sendWebhook(base, payload, { eventId: `evt_flutter_first_${randomUUID()}` })).status, 202);
      const workerResult = await processor.processBatch({ limit: 1 });
      assert.equal(workerResult.processed, 1);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal(await prisma.orderItem.count({ where: { order: { userId: data.users[0].id } } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('webhook and Flutter verification for the same captured payment finalize once under PostgreSQL locking', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ holdPaymentFetch: true });
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const payload = webhookPayload('payment.captured', state.payments.get(created.paymentId));
      await sendWebhook(base, payload, { eventId: `evt_${randomUUID()}` });

      const workerPromise = processor.processBatch({ limit: 1 });
      await state.paymentFetchFirstStarted.promise;
      const flutterPromise = verify(base, data.users[0].id, verificationBody(created.attempt, created.paymentId));
      await state.paymentFetchStarted.promise;
      state.releasePaymentFetch.resolve();
      const [worker, flutterResponse] = await Promise.all([workerPromise, flutterPromise]);
      assert.equal(worker.processed, 1);
      assert.equal(flutterResponse.status, 200);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    state.releasePaymentFetch.resolve();
    await cleanup(data.fixture);
  }
});

test('authorized and failed webhook events never mark an order paid or release reserved stock', async () => {
  const authorizedData = await createFixture({ stock: 8 });
  const failedData = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const authorized = await createAttempt(base, authorizedData, state);
      state.payments.get(authorized.paymentId).status = 'authorized';
      const failed = await createAttempt(base, failedData, state);
      state.payments.get(failed.paymentId).status = 'failed';

      await sendWebhook(base, webhookPayload('payment.authorized', state.payments.get(authorized.paymentId)), { eventId: `evt_${randomUUID()}` });
      await sendWebhook(base, webhookPayload('payment.failed', state.payments.get(failed.paymentId)), { eventId: `evt_${randomUUID()}` });
      const result = await processor.processBatch({ limit: 10 });
      assert.equal(result.processed, 2);
      assert.equal(await prisma.order.count({ where: { userId: { in: [authorizedData.users[0].id, failedData.users[0].id] } } }), 0);
      assert.equal((await prisma.product.findUnique({ where: { id: authorizedData.product.id } })).stockQuantity, 7);
      assert.equal((await prisma.product.findUnique({ where: { id: failedData.product.id } })).stockQuantity, 7);
      assert.equal((await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: authorized.attempt.attemptId } })).status, 'reserved');
      assert.equal((await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: failed.attempt.attemptId } })).status, 'reserved');
    });
  } finally {
    await cleanup(authorizedData.fixture);
    await cleanup(failedData.fixture);
  }
});

test('late captured webhook on a released attempt is recorded for review without creating an order', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      await prisma.razorpayCheckoutAttempt.update({ where: { id: created.attempt.attemptId }, data: { status: 'released' } });
      await prisma.product.update({ where: { id: data.product.id }, data: { stockQuantity: { increment: 1 } } });
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId: `evt_${randomUUID()}` });
      const result = await processor.processBatch({ limit: 1 });
      assert.equal(result.manualReview, 1);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(attempt.status, 'released');
      assert.equal(attempt.reconciliationOutcome, 'captured_payment_on_inactive_attempt');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 8);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('a second distinct captured payment for one attempt is recorded as a conflict', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const original = state.payments.get(created.paymentId);
      const conflicting = { ...original, id: `pay_conflict${randomUUID().replaceAll('-', '')}` };
      state.payments.set(conflicting.id, conflicting);
      await sendWebhook(base, webhookPayload('payment.captured', original), { eventId: `evt_${randomUUID()}` });
      await sendWebhook(base, webhookPayload('payment.captured', conflicting), { eventId: `evt_${randomUUID()}` });
      assert.equal((await processor.processBatch({ limit: 1 })).processed, 1);
      assert.equal((await processor.processBatch({ limit: 1 })).manualReview, 1);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(attempt.status, 'completed');
      assert.equal(attempt.razorpayPaymentId, original.id);
      assert.equal(attempt.reconciliationData.at(-1).type, 'different_captured_payment');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('two PostgreSQL webhook workers cannot claim or finalize the same event twice', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway({ holdPaymentFetch: true });
  const workerA = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  const workerB = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId: `evt_${randomUUID()}` });
      const firstPromise = workerA.processBatch({ limit: 1 });
      await state.paymentFetchFirstStarted.promise;
      const second = await workerB.processBatch({ limit: 1 });
      assert.equal(second.claimed, 0);
      state.releasePaymentFetch.resolve();
      const first = await firstPromise;
      assert.equal(first.processed, 1);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    state.releasePaymentFetch.resolve();
    await cleanup(data.fixture);
  }
});

test('reclaimed lease fences an active stale worker from finalizing or overwriting the newer result', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const firstFetchStarted = makeDeferred();
  const releaseFirstFetch = makeDeferred();
  state.paymentFetchHook = async (callNumber) => {
    if (callNumber === 1) {
      firstFetchStarted.resolve();
      await releaseFirstFetch.promise;
    }
  };
  const workerA = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  const workerB = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const eventId = `evt_fenced_${randomUUID()}`;
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId });
      const eventRow = await prisma.razorpayWebhookEvent.findUnique({ where: { eventId } });

      const staleWorkerPromise = workerA.processBatch({ limit: 1 });
      await firstFetchStarted.promise;
      await prisma.razorpayWebhookEvent.update({
        where: { id: eventRow.id },
        data: { processingClaimExpiresAt: new Date(Date.now() - 1_000) },
      });

      const newWorker = await workerB.processBatch({ limit: 1 });
      assert.equal(newWorker.processed, 1);
      const newResult = await prisma.razorpayWebhookEvent.findUnique({ where: { id: eventRow.id } });
      assert.equal(newResult.processingStatus, 'processed');
      assert.equal(newResult.lastOutcome, 'captured_payment_finalized');

      releaseFirstFetch.resolve();
      const staleWorker = await staleWorkerPromise;
      assert.equal(staleWorker.processed, 0);
      assert.equal(staleWorker.lostClaim, 1);
      const finalEvent = await prisma.razorpayWebhookEvent.findUnique({ where: { id: eventRow.id } });
      assert.equal(finalEvent.processingStatus, 'processed');
      assert.equal(finalEvent.lastOutcome, 'captured_payment_finalized');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 7);
    });
  } finally {
    releaseFirstFetch.resolve();
    await cleanup(data.fixture);
  }
});

test('webhook worker recovers a processing lease left by a crashed process', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId: `evt_${randomUUID()}` });
      const eventRow = await prisma.razorpayWebhookEvent.findFirst({ where: { paymentId: created.paymentId } });
      await prisma.razorpayWebhookEvent.update({
        where: { id: eventRow.id },
        data: {
          processingStatus: 'processing',
          processingClaimToken: randomUUID(),
          processingClaimExpiresAt: new Date(Date.now() - 1_000),
        },
      });
      const result = await processor.processBatch({ limit: 1 });
      assert.equal(result.processed, 1);
      const recovered = await prisma.razorpayWebhookEvent.findUnique({ where: { id: eventRow.id } });
      assert.equal(recovered.processingStatus, 'processed');
      assert.equal(recovered.processingClaimToken, null);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('permanent gateway authentication failures park the webhook for operator intervention', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const eventId = `evt_parked_${randomUUID()}`;
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId });
      const authFailureGateway = {
        ...gateway,
        fetchPayment: async () => { throw new RazorpayGatewayError(401, 'auth_failed'); },
      };
      const processor = createRazorpayWebhookController(prisma, { gateway: authFailureGateway, webhookSecret: 'mock_webhook_secret' });
      const result = await processor.processBatch({ limit: 1 });
      assert.equal(result.parked, 1);
      const event = await prisma.razorpayWebhookEvent.findUnique({ where: { eventId } });
      assert.equal(event.processingStatus, 'parked');
      assert.match(event.lastOutcome, /gateway_configuration_auth_failed/);
      assert.equal(event.lastError, event.lastOutcome.slice(0, 80));
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('transient gateway failures retry with backoff and can later complete', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      const eventId = `evt_retry_${randomUUID()}`;
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId });
      let failOnce = true;
      const flakyGateway = {
        ...gateway,
        fetchPayment: async (paymentId) => {
          if (failOnce) {
            failOnce = false;
            throw new RazorpayGatewayError(502, 'upstream_error');
          }
          return gateway.fetchPayment(paymentId);
        },
      };
      const processor = createRazorpayWebhookController(prisma, { gateway: flakyGateway, webhookSecret: 'mock_webhook_secret' });
      const first = await processor.processBatch({ limit: 1 });
      assert.equal(first.retry, 1);
      let event = await prisma.razorpayWebhookEvent.findUnique({ where: { eventId } });
      assert.equal(event.processingStatus, 'retry');
      assert.match(event.lastOutcome, /gateway_transient_502_upstream_error/);
      assert.ok(event.nextAttemptAt instanceof Date);

      await prisma.razorpayWebhookEvent.update({ where: { eventId }, data: { nextAttemptAt: new Date(Date.now() - 1_000) } });
      const second = await processor.processBatch({ limit: 1 });
      assert.equal(second.processed, 1);
      event = await prisma.razorpayWebhookEvent.findUnique({ where: { eventId } });
      assert.equal(event.processingStatus, 'processed');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('webhook finalization transaction failure is retried and creates exactly one order', async () => {
  const data = await createFixture({ stock: 8 });
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  const suffix = randomUUID().replaceAll('-', '');
  const functionName = `pc_razorpay_fail_${suffix}`;
  const triggerName = `pc_razorpay_fail_trigger_${suffix}`;
  let triggerInstalled = false;
  let functionInstalled = false;
  try {
    await withApi(gateway, async (base) => {
      const created = await createAttempt(base, data, state);
      await sendWebhook(base, webhookPayload('payment.captured', state.payments.get(created.paymentId)), { eventId: `evt_${randomUUID()}` });
      await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM public.orders WHERE id = NEW.order_id AND user_id = '${data.users[0].id}'::uuid) THEN RAISE EXCEPTION 'injected webhook finalization failure'; END IF; RETURN NEW; END; $$`);
      functionInstalled = true;
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON public.order_items FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);
      triggerInstalled = true;

      const failed = await processor.processBatch({ limit: 1 });
      assert.equal(failed.retry, 1);
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 0);
      assert.equal(await prisma.orderItem.count({ where: { order: { userId: data.users[0].id } } }), 0);
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } });
      assert.equal(attempt.status, 'reserved');
      assert.equal(attempt.razorpayPaymentId, created.paymentId);
      let eventRow = await prisma.razorpayWebhookEvent.findFirst({ where: { paymentId: created.paymentId } });
      assert.equal(eventRow.processingStatus, 'retry');

      await prisma.$executeRawUnsafe(`DROP TRIGGER ${triggerName} ON public.order_items`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION public.${functionName}()`);
      triggerInstalled = false;
      functionInstalled = false;
      await prisma.razorpayWebhookEvent.update({ where: { id: eventRow.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      const retried = await processor.processBatch({ limit: 1 });
      assert.equal(retried.processed, 1);
      eventRow = await prisma.razorpayWebhookEvent.findUnique({ where: { id: eventRow.id } });
      assert.equal(eventRow.processingStatus, 'processed');
      assert.equal(await prisma.order.count({ where: { userId: data.users[0].id } }), 1);
      assert.equal((await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attempt.attemptId } })).status, 'completed');
    });
  } finally {
    if (triggerInstalled) {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.order_items`);
    }
    if (functionInstalled) {
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
    await cleanup(data.fixture);
  }
});

test('webhook group finalization clears only original unchanged basket rows', async () => {
  const data = await createFixture({ stock: 8 });
  const household = await addHouseholdBasket(data, 2);
  const { gateway, state } = makeGateway();
  const processor = createRazorpayWebhookController(prisma, { gateway, webhookSecret: 'mock_webhook_secret' });
  let secondProduct;
  try {
    await withApi(gateway, async (base) => {
      secondProduct = await prisma.product.create({
        data: { name: `Razorpay Original Basket Product ${randomUUID()}`, price: '5.00', stockQuantity: 8, isAvailable: true, categoryId: data.product.categoryId },
      });
      data.fixture.extraProductIds.push(secondProduct.id);
      const unchangedOriginal = await prisma.sharedBasketItem.create({
        data: { householdId: household.id, productId: secondProduct.id, quantity: 1, addedBy: data.users[0].id },
      });
      const response = await request(`${base}/create-order`, data.users[0].id, {
        addressId: data.addresses[0].id,
        idempotencyKey: randomUUID(),
        householdId: household.id.toString(),
      });
      assert.equal(response.status, 201);
      const created = (await response.json()).data;
      const attempt = await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attemptId } });
      const originalItemIds = attempt.itemsSnapshot.map((item) => BigInt(item.shared_basket_item_id));
      assert.equal(originalItemIds.length, 2);
      const changedOriginalItemId = BigInt(attempt.itemsSnapshot.find((item) => item.product_id === data.product.id.toString()).shared_basket_item_id);
      assert.ok(originalItemIds.includes(changedOriginalItemId));
      await prisma.sharedBasketItem.update({ where: { id: changedOriginalItemId }, data: { quantity: 3 } });

      const newProduct = await prisma.product.create({
        data: { name: `Razorpay New Basket Product ${randomUUID()}`, price: '6.00', stockQuantity: 8, isAvailable: true, categoryId: data.product.categoryId },
      });
      data.fixture.extraProductIds.push(newProduct.id);
      const addedAfterCheckout = await prisma.sharedBasketItem.create({
        data: { householdId: household.id, productId: newProduct.id, quantity: 1, addedBy: data.users[0].id },
      });
      const paymentId = `pay_groupwebhook${randomUUID().replaceAll('-', '')}`;
      const payment = {
        id: paymentId,
        order_id: created.razorpayOrderId,
        amount: Number(created.amountPaise),
        currency: 'INR',
        status: 'captured',
      };
      state.payments.set(paymentId, payment);
      const webhookResponse = await sendWebhook(base, webhookPayload('order.paid', payment), { eventId: `evt_${randomUUID()}` });
      assert.equal(webhookResponse.status, 202, await webhookResponse.text());
      const result = await processor.processBatch({ limit: 1 });
      const eventRecord = await prisma.razorpayWebhookEvent.findFirst({ where: { paymentId } });
      assert.equal(result.processed, 1, JSON.stringify({ result, eventRecord }));
      const order = await prisma.order.findUnique({ where: { id: BigInt((await prisma.razorpayCheckoutAttempt.findUnique({ where: { id: created.attemptId } })).orderId) } });
      assert.equal(order.householdId, household.id);
      assert.equal(order.householdName, household.name);
      assert.equal(await prisma.sharedBasketItem.count({ where: { id: changedOriginalItemId, householdId: household.id, quantity: 3 } }), 1);
      assert.equal(await prisma.sharedBasketItem.count({ where: { id: unchangedOriginal.id } }), 0);
      assert.equal(await prisma.sharedBasketItem.count({ where: { id: addedAfterCheckout.id, quantity: 1 } }), 1);
      assert.equal(await prisma.order.count({ where: { householdId: household.id } }), 1);
    });
  } finally {
    await cleanup(data.fixture);
  }
});
