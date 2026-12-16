import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import { createOrderRouter } from '../src/modules/order/order.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const TEST_SECRET = 'order-api-test-secret';
const CUSTOMER_A = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_B = '22222222-2222-4222-8222-222222222222';
const originalJwtSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = TEST_SECRET;
const testAuthentication = createTestAuthentication(TEST_SECRET);

after(() => {
  if (originalJwtSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalJwtSecret;
  }
});

function token(userId = CUSTOMER_A, role = 'CUSTOMER') {
  return testAuthentication.issueToken(userId, role);
}

function makeAddress(userId = CUSTOMER_A, id = 'address-a', overrides = {}) {
  return {
    userId,
    id,
    tag: 'Home',
    houseNo: '10 Main Street',
    area: 'Downtown',
    landmark: '',
    recipientName: 'Customer One',
    phoneNumber: '+91 98765 43210',
    isDefault: false,
    ...overrides,
  };
}

function makeProduct(
  id,
  {
    price = '20.00',
    stockQuantity = 10,
    maxPurchaseQuantity = null,
    isAvailable = true,
    categoryIsActive = true,
  } = {},
) {
  return {
    id: BigInt(id),
    name: `Product ${id}`,
    price: new Prisma.Decimal(price),
    stockQuantity,
    maxPurchaseQuantity,
    isAvailable,
    categoryId: categoryIsActive === null ? null : 100n,
    category: categoryIsActive === null ? null : { isActive: categoryIsActive },
  };
}

function makeOrder(overrides = {}) {
  return {
    id: 900n,
    userId: CUSTOMER_A,
    totalAmount: new Prisma.Decimal('70.00'),
    householdId: null,
    householdName: null,
    status: 'placed',
    createdAt: new Date('2026-11-13T10:00:00.000Z'),
    deliveryAddressSnapshot: {
      id: 'address-a',
      tag: 'Home',
      house_no: '10 Main Street',
      area: 'Downtown',
      landmark: '',
      recipient_name: 'Customer One',
      phone_number: '+91 98765 43210',
    },
    paymentMethod: 'COD',
    paymentStatus: 'pending',
    items: [
      {
        productId: 1n,
        productName: 'Product 1',
        quantity: 2,
        unitPrice: new Prisma.Decimal('20.00'),
      },
    ],
    ...overrides,
  };
}

function createDatabase({
  addresses = [makeAddress()],
  products = [makeProduct(1)],
  orders = [],
  households = [{ id: 55n, name: 'The Smiths' }],
  memberships = [{ householdId: 55n, userId: CUSTOMER_A }],
  basketItems = [{ householdId: 55n, productId: 1n, quantity: 2, addedBy: CUSTOMER_A }],
  failOrderCreate = false,
  failOrderStatusHistory = false,
  failStockRestore = false,
} = {}) {
  const state = {
    addresses: addresses.map((address) => ({ ...address })),
    products: products.map((product) => ({ ...product })),
    orders: orders.map((order) => ({ ...order, items: [...order.items] })),
    households: households.map((household) => ({ ...household })),
    memberships: memberships.map((membership) => ({ ...membership })),
    basketItems: basketItems.map((item) => ({ ...item })),
    orderStatusHistory: [],
    nextOrderId: 900n,
  };
  let transactionQueue = Promise.resolve();

  function cloneState() {
    return {
      addresses: state.addresses.map((address) => ({ ...address })),
      products: state.products.map((product) => ({ ...product })),
      orders: state.orders.map((order) => ({ ...order, items: [...order.items] })),
      households: state.households.map((household) => ({ ...household })),
      memberships: state.memberships.map((membership) => ({ ...membership })),
      basketItems: state.basketItems.map((item) => ({ ...item })),
      orderStatusHistory: [...state.orderStatusHistory],
      nextOrderId: state.nextOrderId,
    };
  }

  function createTransaction(draft) {
    return {
      customerAddress: {
        async findUnique({ where }) {
          const { userId, id } = where.userId_id;
          const address = draft.addresses.find(
            (row) => row.userId === userId && row.id === id,
          );
          return address ? { ...address } : null;
        },
      },
      householdMember: {
        async findUnique({ where }) {
          const { householdId, userId } = where.householdId_userId;
          return draft.memberships.find(
            (row) => row.householdId === householdId && row.userId === userId,
          ) ?? null;
        },
      },
      sharedBasketItem: {
        async findMany({ where }) {
          return draft.basketItems
            .filter((row) => row.householdId === where.householdId)
            .map((row) => ({ ...row }));
        },
        async deleteMany({ where }) {
          const before = draft.basketItems.length;
          draft.basketItems = draft.basketItems.filter(
            (row) => row.householdId !== where.householdId,
          );
          return { count: before - draft.basketItems.length };
        },
      },
      async $queryRaw(strings, ...values) {
        assert.match(strings.join('?'), /FOR (UPDATE|SHARE)/);
        const query = strings.join('?');
        if (query.includes('FROM public.orders')) {
          const [orderId, userId] = values;
          assert.equal(typeof orderId, 'bigint');
          const order = draft.orders.find(
            (row) => row.id === orderId && row.userId === userId,
          );
          return order ? [{ id: order.id }] : [];
        }
        if (query.includes('FROM public.households')) {
          const [householdId] = values;
          const household = draft.households.find((row) => row.id === householdId);
          return household ? [{ id: household.id, name: household.name }] : [];
        }
        if (query.includes('FROM public.products')) {
          const [productId] = values;
          assert.equal(typeof productId, 'bigint');
          return draft.products.some((product) => product.id === productId)
            ? [{ id: productId }]
            : [];
        }
        assert.equal(typeof values[0], 'bigint');
        return [];
      },
      product: {
        async findMany({ where }) {
          const ids = new Set(where.id.in.map((id) => id.toString()));
          return draft.products
            .filter((product) => ids.has(product.id.toString()))
            .map((product) => ({ ...product }));
        },
        async updateMany({ where, data }) {
          const product = draft.products.find((row) => {
            if (row.id !== where.id) return false;
            if (where.isAvailable !== undefined && row.isAvailable !== where.isAvailable) return false;
            if (where.stockQuantity?.gte !== undefined && row.stockQuantity < where.stockQuantity.gte) return false;
            return true;
          });
          if (!product) return { count: 0 };
          if (failStockRestore && data.stockQuantity.increment !== undefined) return { count: 0 };
          if (data.stockQuantity.decrement !== undefined) {
            product.stockQuantity -= data.stockQuantity.decrement;
          } else {
            product.stockQuantity += data.stockQuantity.increment;
          }
          return { count: 1 };
        },
      },
      category: {
        async findMany({ where }) {
          const ids = new Set(where.id.in.map((id) => id.toString()));
          return [
            ...new Map(
              draft.products
                .filter(
                  (product) =>
                    product.categoryId !== null &&
                    ids.has(product.categoryId.toString()),
                )
                .map((product) => [
                  product.categoryId.toString(),
                  {
                    id: product.categoryId,
                    isActive: product.category.isActive,
                  },
                ]),
            ).values(),
          ];
        },
      },
      order: {
        async findFirst({ where }) {
          return draft.orders.find((row) => {
            if (row.id !== where.id) return false;
            const userId = where.userId ?? where.OR?.[0]?.userId;
            return row.userId === userId || (row.householdId !== null && draft.memberships.some(
              (member) => member.householdId === row.householdId && member.userId === userId,
            ));
          }) ?? null;
        },
        async findUnique({ where }) {
          const order = draft.orders.find((row) => row.id === where.id);
          return order ?? null;
        },
        async updateMany({ where, data }) {
          const order = draft.orders.find(
            (row) =>
              row.id === where.id &&
              row.userId === where.userId &&
              row.status === where.status,
          );
          if (!order) return { count: 0 };
          Object.assign(order, data);
          return { count: 1 };
        },
        async create({ data }) {
          if (failOrderCreate) {
            throw Object.assign(new Error('database detail not for response'), {
              code: 'P2000',
            });
          }
          const order = {
            id: draft.nextOrderId++,
            userId: data.userId,
            householdId: data.householdId ?? null,
            householdName: data.householdName ?? null,
            totalAmount: data.totalAmount,
            status: data.status,
            createdAt: new Date(),
            paymentMethod: data.paymentMethod,
            paymentStatus: data.paymentStatus,
            deliveryAddressSnapshot: data.deliveryAddressSnapshot,
            items: data.items.create,
          };
          draft.orders.push(order);
          return {
            id: order.id,
            status: order.status,
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
          };
        },
      },
      orderStatusHistory: {
        async create({ data }) {
          if (failOrderStatusHistory) throw new Error('history insert failed');
          const record = { id: BigInt(draft.orderStatusHistory.length + 1), createdAt: new Date(), ...data };
          draft.orderStatusHistory.push(record);
          return record;
        },
      },
    };
  }

  return {
    state,
    order: {
      async findFirst({ where }) {
        const userId = where.userId ?? where.OR?.[0]?.userId;
        return state.orders.find((row) => row.id === where.id && (
          row.userId === userId || (row.householdId !== null && state.memberships.some(
            (member) => member.householdId === row.householdId && member.userId === userId,
          ))
        )) ?? null;
      },
      async findMany({ where }) {
        const userId = where.OR[0].userId;
        return state.orders.filter((row) => row.userId === userId || (
          row.householdId !== null && state.memberships.some(
            (member) => member.householdId === row.householdId && member.userId === userId,
          )
        ));
      },
    },
    async $transaction(callback) {
      const previous = transactionQueue;
      let release;
      transactionQueue = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      const draft = cloneState();
      try {
        const result = await callback(createTransaction(draft));
        Object.assign(state, draft);
        return result;
      } finally {
        release();
      }
    },
  };
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/orders', createOrderRouter(database, { authenticate: testAuthentication.authenticate }));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  try {
    await callback(`http://127.0.0.1:${port}/api/orders/checkout`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function request(url, { userToken, body, method = 'POST' } = {}) {
  const headers = { connection: 'close' };
  if (userToken) headers.authorization = `Bearer ${userToken}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function checkoutPayload(overrides = {}) {
  return {
    addressId: 'address-a',
    items: [{ productId: '1', quantity: 1 }],
    paymentMethod: 'COD',
    ...overrides,
  };
}

function cancellationUrl(checkoutUrl, orderId = '900') {
  return checkoutUrl.replace(/\/checkout$/, `/${orderId}/cancel`);
}

function householdCheckoutUrl(checkoutUrl) {
  return checkoutUrl.replace(/\/checkout$/, '/household-checkout');
}

function trackingUrl(checkoutUrl, orderId = '900') {
  return checkoutUrl.replace(/\/checkout$/, `/${orderId}/tracking`);
}

test('customer can retrieve own tracking with no assigned partner', async () => {
  const database = createDatabase({
    orders: [makeOrder({ assignedDeliveryPartnerId: null, deliveryPartner: null })],
  });
  await withApi(database, async (url) => {
    const response = await request(trackingUrl(url), {
      userToken: token(),
      method: 'GET',
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.data, {
      orderId: '900',
      status: 'placed',
      createdAt: '2026-11-13T10:00:00.000Z',
      totalAmount: '70.00',
      isGroupOrder: false,
      isPurchaser: true,
      householdId: null,
      householdName: null,
      deliveryAddressSnapshot: makeOrder().deliveryAddressSnapshot,
      assignmentStatus: 'unassigned',
      deliveryPartner: null,
      items: [{
        productId: '1',
        productName: 'Product 1',
        quantity: 2,
        unitPrice: '20.00',
      }],
    });
  });
});

test('tracking requires customer auth and hides foreign or missing orders', async () => {
  const database = createDatabase({ orders: [makeOrder({ userId: CUSTOMER_B })] });
  await withApi(database, async (url) => {
    const unauthenticated = await request(trackingUrl(url), { method: 'GET' });
    assert.equal(unauthenticated.status, 401);
    const admin = await request(trackingUrl(url), {
      userToken: token(CUSTOMER_A, 'ADMIN'),
      method: 'GET',
    });
    assert.equal(admin.status, 403);
    const foreign = await request(trackingUrl(url), {
      userToken: token(),
      method: 'GET',
    });
    assert.equal(foreign.status, 404);
    const missing = await request(trackingUrl(url, '901'), {
      userToken: token(),
      method: 'GET',
    });
    assert.equal(missing.status, 404);
  });
});

test('tracking returns assigned partner name without sensitive partner fields', async () => {
  const database = createDatabase({
    orders: [makeOrder({
      assignedDeliveryPartnerId: CUSTOMER_B,
      deliveryPartner: {
        id: CUSTOMER_B,
        fullName: 'Delivery Partner',
        email: 'private@example.test',
        passwordHash: 'secret-hash',
        token: 'secret-token',
      },
    })],
  });
  await withApi(database, async (url) => {
    const response = await request(trackingUrl(url), {
      userToken: token(),
      method: 'GET',
    });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.assignmentStatus, 'assigned');
    assert.deepEqual(data.deliveryPartner, { name: 'Delivery Partner' });
    assert.doesNotMatch(JSON.stringify(data), /private@example|secret-hash|secret-token/);
    assert.equal(data.deliveryPartner.id, undefined);
  });
});

test('tracking returns the persisted cancelled and delivered statuses', async () => {
  const database = createDatabase({
    orders: [
      makeOrder({ status: 'cancelled' }),
      makeOrder({ id: 901n, status: 'delivered' }),
    ],
  });
  await withApi(database, async (url) => {
    for (const [id, expected] of [['900', 'cancelled'], ['901', 'delivered']]) {
      const response = await request(trackingUrl(url, id), {
        userToken: token(),
        method: 'GET',
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.status, expected);
    }
  });
});

test('current household members can view group order history and tracking only', async () => {
  const groupOrder = makeOrder({ householdId: 55n, householdName: 'The Smiths' });
  const database = createDatabase({
    orders: [groupOrder],
    memberships: [
      { householdId: 55n, userId: CUSTOMER_A },
      { householdId: 55n, userId: CUSTOMER_B },
    ],
  });
  await withApi(database, async (url) => {
    const history = await request(url.replace(/\/checkout$/, ''), {
      userToken: token(CUSTOMER_B), method: 'GET',
    });
    assert.equal(history.status, 200);
    const historyOrder = (await history.json()).data[0];
    assert.equal(historyOrder.isGroupOrder, true);
    assert.equal(historyOrder.householdName, 'The Smiths');

    const tracking = await request(trackingUrl(url), {
      userToken: token(CUSTOMER_B), method: 'GET',
    });
    assert.equal(tracking.status, 200);
    assert.equal((await tracking.json()).data.householdName, 'The Smiths');

    const nonMember = await request(trackingUrl(url), {
      userToken: token('33333333-3333-4333-8333-333333333333'), method: 'GET',
    });
    assert.equal(nonMember.status, 404);
  });
});

test('group checkout uses the locked shared basket, creates a named group order, and clears it atomically', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { price: '20.25', stockQuantity: 3 })],
    basketItems: [{ householdId: 55n, productId: 1n, quantity: 2, addedBy: CUSTOMER_B }],
  });
  await withApi(database, async (url) => {
    const response = await request(householdCheckoutUrl(url), {
      userToken: token(),
      body: { addressId: 'address-a', householdId: '55' },
    });
    assert.equal(response.status, 201);
    const data = (await response.json()).data;
    assert.equal(data.isGroupOrder, true);
    assert.equal(data.householdId, '55');
    assert.equal(data.householdName, 'The Smiths');
    assert.equal(data.totalAmount, '70.50');
    assert.equal(database.state.orders[0].userId, CUSTOMER_A);
    assert.equal(database.state.orders[0].householdId, 55n);
    assert.equal(database.state.orders[0].householdName, 'The Smiths');
    assert.equal(database.state.orders[0].items[0].quantity, 2);
    assert.equal(database.state.products[0].stockQuantity, 1);
    assert.equal(database.state.basketItems.length, 0);
  });
});

test('group checkout requires a customer member and preserves basket on validation or stock failure', async () => {
  const payload = { addressId: 'address-a', householdId: '55' };
  const database = createDatabase({
    products: [makeProduct(1, { stockQuantity: 1 })],
    basketItems: [{ householdId: 55n, productId: 1n, quantity: 2, addedBy: CUSTOMER_A }],
  });
  await withApi(database, async (url) => {
    const unauthenticated = await request(householdCheckoutUrl(url), { body: payload });
    assert.equal(unauthenticated.status, 401);
    const nonMember = await request(householdCheckoutUrl(url), {
      userToken: token(CUSTOMER_B), body: payload,
    });
    assert.equal(nonMember.status, 404);
    const insufficientStock = await request(householdCheckoutUrl(url), {
      userToken: token(), body: payload,
    });
    assert.equal(insufficientStock.status, 409);
    assert.equal(database.state.orders.length, 0);
    assert.equal(database.state.basketItems.length, 1);
    assert.equal(database.state.products[0].stockQuantity, 1);
  });
});

test('app registers POST /api/orders/checkout', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  try {
    const response = await request(
      `http://127.0.0.1:${port}/api/orders/checkout`,
    );
    assert.equal(response.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('checkout rejects missing, invalid, and non-customer authentication', async () => {
  await withApi(createDatabase(), async (url) => {
    const missing = await request(url);
    assert.equal(missing.status, 401);

    const invalid = await request(url, { userToken: 'invalid.jwt.token' });
    assert.equal(invalid.status, 401);

    const nonCustomer = await request(url, {
      userToken: token(CUSTOMER_A, 'ADMIN'),
    });
    assert.equal(nonCustomer.status, 403);
  });
});

test('successful COD checkout uses server prices, snapshots address, and decrements stock', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { price: '20.25', stockQuantity: 3 })],
  });
  await withApi(database, async (url) => {
    const response = await request(url, {
      userToken: token(),
      body: checkoutPayload(),
    });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).data, {
      orderId: '900',
      status: 'placed',
      paymentMethod: 'COD',
      paymentStatus: 'pending',
      subtotal: '20.25',
      deliveryFee: '30.00',
      totalAmount: '50.25',
    });

    assert.equal(database.state.products[0].stockQuantity, 2);
    assert.equal(database.state.orders.length, 1);
    assert.equal(database.state.orders[0].userId, CUSTOMER_A);
    assert.deepEqual(database.state.orders[0].deliveryAddressSnapshot, {
      id: 'address-a',
      tag: 'Home',
      house_no: '10 Main Street',
      area: 'Downtown',
      landmark: '',
      recipient_name: 'Customer One',
      phone_number: '+91 98765 43210',
    });
    assert.equal(database.state.orders[0].items[0].unitPrice.toFixed(2), '20.25');
  });
});

test('checkout rejects missing, foreign, and incomplete addresses', async () => {
  const database = createDatabase({
    addresses: [
      makeAddress(CUSTOMER_B, 'owned-by-b'),
      makeAddress(CUSTOMER_A, 'incomplete', { area: '   ' }),
    ],
  });
  await withApi(database, async (url) => {
    for (const [addressId, expectedStatus] of [
      ['not-found', 404],
      ['owned-by-b', 404],
      ['incomplete', 422],
    ]) {
      const response = await request(url, {
        userToken: token(),
        body: checkoutPayload({ addressId }),
      });
      assert.equal(response.status, expectedStatus);
      assert.equal((await response.json()).success, false);
    }
    assert.equal(database.state.orders.length, 0);
  });
});

test('checkout validates cart, IDs, quantities, payment method, and rejects client prices', async () => {
  const database = createDatabase();
  const invalidBodies = [
    checkoutPayload({ items: [] }),
    checkoutPayload({ items: [{ productId: 'bad-id', quantity: 1 }] }),
    checkoutPayload({ items: [{ productId: '-1', quantity: 1 }] }),
    checkoutPayload({ items: [{ productId: 1, quantity: 0 }] }),
    checkoutPayload({ items: [{ productId: 1, quantity: -1 }] }),
    checkoutPayload({ items: [{ productId: 1, quantity: 1.5 }] }),
    checkoutPayload({ items: [{ productId: 1, quantity: '2' }] }),
    checkoutPayload({ items: [{ productId: 1, quantity: 1, price: 0.01 }] }),
    checkoutPayload({ paymentMethod: 'razorpay' }),
    checkoutPayload({ totalAmount: 0.01 }),
    checkoutPayload({ userId: CUSTOMER_B }),
    checkoutPayload({ addressId: ' ' }),
  ];

  await withApi(database, async (url) => {
    for (const body of invalidBodies) {
      const response = await request(url, {
        userToken: token(),
        body,
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
    }
    assert.equal(database.state.orders.length, 0);
    assert.equal(database.state.products[0].stockQuantity, 10);
  });
});

test('COD checkout enforces a configured per-order purchase limit independently of stock', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { stockQuantity: 20, maxPurchaseQuantity: 5 })],
  });
  await withApi(database, async (url) => {
    const overLimit = await request(url, {
      userToken: token(),
      body: checkoutPayload({ items: [{ productId: '1', quantity: 6 }] }),
    });
    assert.equal(overLimit.status, 422);
    assert.equal(database.state.orders.length, 0);
    assert.equal(database.state.products[0].stockQuantity, 20);

    const atLimit = await request(url, {
      userToken: token(),
      body: checkoutPayload({ items: [{ productId: '1', quantity: 5 }] }),
    });
    assert.equal(atLimit.status, 201);
    assert.equal(database.state.orders[0].items[0].quantity, 5);
    assert.equal(database.state.products[0].stockQuantity, 15);
  });
});

test('duplicate product IDs aggregate quantities before stock validation and order creation', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { stockQuantity: 3 })],
  });
  await withApi(database, async (url) => {
    const response = await request(url, {
      userToken: token(),
      body: checkoutPayload({
        items: [
          { productId: 1, quantity: 1 },
          { productId: '1', quantity: 2 },
        ],
      }),
    });
    assert.equal(response.status, 201);
    assert.equal(database.state.products[0].stockQuantity, 0);
    assert.equal(database.state.orders[0].items.length, 1);
    assert.equal(database.state.orders[0].items[0].quantity, 3);
    assert.equal(database.state.orders[0].items[0].unitPrice.toFixed(2), '20.00');
  });
});

test('checkout rejects nonexistent, unavailable, and understocked products', async () => {
  const database = createDatabase({
    products: [
      makeProduct(1, { stockQuantity: 1 }),
      makeProduct(2, { isAvailable: false }),
      makeProduct(3, { price: '-0.01' }),
      makeProduct(4, { categoryIsActive: false }),
    ],
  });
  await withApi(database, async (url) => {
    for (const items of [
      [{ productId: '99', quantity: 1 }],
      [{ productId: '1', quantity: 2 }],
      [{ productId: '2', quantity: 1 }],
      [{ productId: '3', quantity: 1 }],
      [{ productId: '4', quantity: 1 }],
    ]) {
      const response = await request(url, {
        userToken: token(),
        body: checkoutPayload({ items }),
      });
      assert.equal(response.status, items[0].productId === '99' ? 404 : 409);
      assert.equal((await response.json()).success, false);
    }
    assert.equal(database.state.orders.length, 0);
    assert.equal(database.state.products[0].stockQuantity, 1);
  });
});

test('failed order creation rolls back all stock changes', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { stockQuantity: 2 })],
    failOrderCreate: true,
  });
  await withApi(database, async (url) => {
    const response = await request(url, {
      userToken: token(),
      body: checkoutPayload(),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      success: false,
      message: 'Unable to complete checkout.',
    });
    assert.equal(database.state.products[0].stockQuantity, 2);
    assert.equal(database.state.orders.length, 0);
  });
});

test('concurrent checkouts cannot oversell the same stock', async () => {
  const database = createDatabase({
    products: [makeProduct(1, { stockQuantity: 1 })],
  });
  await withApi(database, async (url) => {
    const responses = await Promise.all([
      request(url, { userToken: token(), body: checkoutPayload() }),
      request(url, { userToken: token(), body: checkoutPayload() }),
    ]);
    assert.deepEqual(
      responses.map((response) => response.status).sort(),
      [201, 409],
    );
    assert.equal(database.state.products[0].stockQuantity, 0);
    assert.equal(database.state.orders.length, 1);
  });
});

test('customer can cancel a placed order and the saved stock is restored atomically', async () => {
  const database = createDatabase({
    orders: [makeOrder()],
    products: [makeProduct(1, { stockQuantity: 6 })],
  });
  await withApi(database, async (url) => {
    const response = await request(cancellationUrl(url), {
      userToken: token(),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.data.orderId, '900');
    assert.equal(body.data.status, 'cancelled');
    assert.equal(body.data.paymentStatus, 'pending');
    assert.equal(database.state.orders[0].status, 'cancelled');
    assert.equal(database.state.products[0].stockQuantity, 8);
    assert.equal(database.state.orderStatusHistory.length, 1);
    assert.deepEqual(
      {
        previousStatus: database.state.orderStatusHistory[0].previousStatus,
        newStatus: database.state.orderStatusHistory[0].newStatus,
        actorUserId: database.state.orderStatusHistory[0].actorUserId,
        actorRole: database.state.orderStatusHistory[0].actorRole,
      },
      { previousStatus: 'placed', newStatus: 'cancelled', actorUserId: CUSTOMER_A, actorRole: 'CUSTOMER' },
    );
  });
});

test('cancellation rolls back order status and history when stock restoration affects no product', async () => {
  const database = createDatabase({
    orders: [makeOrder()],
    products: [makeProduct(1, { stockQuantity: 6 })],
    failStockRestore: true,
  });
  await withApi(database, async (url) => {
    const response = await request(cancellationUrl(url), { userToken: token() });
    assert.equal(response.status, 409);
    assert.equal(database.state.orders[0].status, 'placed');
    assert.equal(database.state.products[0].stockQuantity, 6);
    assert.equal(database.state.orderStatusHistory.length, 0);
  });
});

test('cancellation rolls back status and stock if history insertion fails', async () => {
  const database = createDatabase({
    orders: [makeOrder()],
    products: [makeProduct(1, { stockQuantity: 6 })],
    failOrderStatusHistory: true,
  });
  await withApi(database, async (url) => {
    const response = await request(cancellationUrl(url), { userToken: token() });
    assert.equal(response.status, 500);
    assert.equal(database.state.orders[0].status, 'placed');
    assert.equal(database.state.products[0].stockQuantity, 6);
    assert.equal(database.state.orderStatusHistory.length, 0);
  });
});

test('order cancellation requires an authenticated customer', async () => {
  const database = createDatabase({ orders: [makeOrder()] });
  await withApi(database, async (url) => {
    const unauthenticated = await request(cancellationUrl(url));
    assert.equal(unauthenticated.status, 401);

    const admin = await request(cancellationUrl(url), {
      userToken: token(CUSTOMER_A, 'ADMIN'),
    });
    assert.equal(admin.status, 403);
    assert.equal(database.state.orders[0].status, 'placed');
  });
});

test('customer cannot cancel another customer order; missing order is not found', async () => {
  const database = createDatabase({
    orders: [makeOrder({ userId: CUSTOMER_B })],
  });
  await withApi(database, async (url) => {
    const foreign = await request(cancellationUrl(url), {
      userToken: token(CUSTOMER_A),
    });
    assert.equal(foreign.status, 404);

    const missing = await request(cancellationUrl(url, '901'), {
      userToken: token(CUSTOMER_A),
    });
    assert.equal(missing.status, 404);
    assert.equal(database.state.orders[0].status, 'placed');
  });
});

test('already cancelled and delivered orders cannot be cancelled again', async () => {
  const database = createDatabase({
    orders: [
      makeOrder({ status: 'cancelled' }),
      makeOrder({ id: 901n, status: 'delivered' }),
    ],
    products: [makeProduct(1, { stockQuantity: 6 })],
  });
  await withApi(database, async (url) => {
    const alreadyCancelled = await request(cancellationUrl(url), {
      userToken: token(),
    });
    assert.equal(alreadyCancelled.status, 409);
    const repeated = await request(cancellationUrl(url), {
      userToken: token(),
    });
    assert.equal(repeated.status, 409);
    assert.match((await repeated.json()).message, /already been cancelled/i);

    const delivered = await request(cancellationUrl(url, '901'), {
      userToken: token(),
    });
    assert.equal(delivered.status, 409);
    assert.match((await delivered.json()).message, /Only placed orders/i);
    assert.equal(database.state.products[0].stockQuantity, 6);
  });
});

test('paid order cancellation preserves payment status and does not claim a refund', async () => {
  const database = createDatabase({
    orders: [makeOrder({ paymentMethod: 'razorpay', paymentStatus: 'paid' })],
    products: [makeProduct(1, { stockQuantity: 6 })],
  });
  await withApi(database, async (url) => {
    const response = await request(cancellationUrl(url), {
      userToken: token(),
    });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.status, 'cancelled');
    assert.equal(data.paymentStatus, 'paid');
    assert.deepEqual(data.refund, {
      status: 'not_processed',
      message: 'Refund processing is separate and has not been initiated.',
    });
    assert.equal(database.state.orders[0].paymentStatus, 'paid');
  });
});

test('concurrent cancellation attempts update the order and restore stock only once', async () => {
  const database = createDatabase({
    orders: [makeOrder()],
    products: [makeProduct(1, { stockQuantity: 6 })],
  });
  await withApi(database, async (url) => {
    const responses = await Promise.all([
      request(cancellationUrl(url), { userToken: token() }),
      request(cancellationUrl(url), { userToken: token() }),
    ]);
    assert.deepEqual(
      responses.map((response) => response.status).sort(),
      [200, 409],
    );
    assert.equal(database.state.orders[0].status, 'cancelled');
    assert.equal(database.state.products[0].stockQuantity, 8);
  });
});
