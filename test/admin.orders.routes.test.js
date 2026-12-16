import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-orders-test-secret';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const DELIVERY = '33333333-3333-4333-8333-333333333333';
const addressSearch = (term) => ['tag', 'house_no', 'area', 'landmark', 'recipient_name', 'phone_number'].map((field) => ({ deliveryAddressSnapshot: { path: [field], string_contains: term } }));
const previousSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const auth = createTestAuthentication(SECRET);

after(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

function sampleOrder(overrides = {}) {
  return {
    id: 9007199254740993n,
    userId: CUSTOMER,
    totalAmount: new Prisma.Decimal('58.50'),
    status: 'placed',
    createdAt: new Date('2026-11-16T12:34:56.000Z'),
    paymentMethod: 'COD',
    paymentStatus: 'pending',
    householdId: 99n,
    householdName: 'Family Market',
    deliveryAddressSnapshot: { area: 'North', phone_number: '+911234567890' },
    customer: { id: CUSTOMER, fullName: 'Asha Customer', email: 'asha@example.test', passwordHash: 'never' },
    deliveryPartner: { id: DELIVERY, fullName: 'Delivery Person', passwordHash: 'never' },
    items: [
      { id: 3n, productId: 81n, productName: 'Historical Milk Name', quantity: 2, unitPrice: new Prisma.Decimal('29.25') },
    ],
    razorpayCheckoutAttempt: null,
    ...overrides,
  };
}

function setup({ orders = [sampleOrder()], total = orders.length, fail = null } = {}) {
  const calls = { count: [], findMany: [], findUnique: [] };
  const db = {
    order: {
      async count(args) { calls.count.push(args); if (fail === 'count') throw new Error('private database details'); return total; },
      async findMany(args) { calls.findMany.push(args); if (fail === 'findMany') throw new Error('private database details'); return orders; },
      async findUnique(args) { calls.findUnique.push(args); if (fail === 'findUnique') throw new Error('private database details'); return orders.find((order) => order.id === args.where.id) ?? null; },
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(db, { authenticate: auth.authenticate }));
  return { app, calls };
}

function setupTransition({ status = 'placed', failHistory = false } = {}) {
  const calls = { orderUpdates: [], history: [] };
  const state = { status };
  const database = {
    async $transaction(callback) {
      const originalStatus = state.status;
      try {
        return await callback({
          async $queryRaw() { return [{ id: 9007199254740993n }]; },
          order: {
            async findUnique() {
              return {
                id: 9007199254740993n,
                status: state.status,
                paymentMethod: 'COD',
                paymentStatus: 'pending',
                createdAt: new Date('2026-11-17T09:00:00.000Z'),
                totalAmount: new Prisma.Decimal('12.50'),
                householdId: null,
                householdName: null,
              };
            },
            async updateMany(args) {
              calls.orderUpdates.push(args);
              if (state.status !== args.where.status) return { count: 0 };
              state.status = args.data.status;
              return { count: 1 };
            },
          },
          orderStatusHistory: {
            async create({ data }) {
              if (failHistory) throw new Error('private history storage detail');
              const entry = { id: 5n, createdAt: new Date('2026-11-17T10:00:00.000Z'), ...data };
              calls.history.push(entry);
              return { id: entry.id, createdAt: entry.createdAt };
            },
          },
        });
      } catch (error) {
        state.status = originalStatus;
        throw error;
      }
    },
    order: {
      async count() { return 0; },
      async findMany() { return []; },
      async findUnique() { return null; },
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(database, { authenticate: auth.authenticate }));
  return { app, calls, state };
}

function setupAssignment({ status = 'preparing', orderExists = true, assignedPartnerId = null, activeAssignment = false, partnerOverrides = {}, failCreate = false, failOrderUpdate = false } = {}) {
  const state = {
    orderStatus: status,
    assignedPartnerId,
    assignments: activeAssignment ? [{ id: 'existing-assignment' }] : [],
    users: new Map([
      [DELIVERY, { id: DELIVERY, fullName: 'Delivery User', role: 'DELIVERY_PARTNER', isActive: true, ...partnerOverrides }],
      [CUSTOMER, { id: CUSTOMER, fullName: 'Customer User', role: 'CUSTOMER', isActive: true }],
      [ADMIN, { id: ADMIN, fullName: 'Admin User', role: 'ADMIN', isActive: true }],
    ]),
  };
  const calls = { updates: [], creates: [] };
  const database = {
    async $transaction(callback) {
      const snapshot = { orderStatus: state.orderStatus, assignedPartnerId: state.assignedPartnerId, assignments: [...state.assignments] };
      try {
        return await callback({
          async $queryRaw(strings) {
            if (strings.join('').includes('public.orders') && !orderExists) return [];
            return [{ id: 9007199254740993n }];
          },
          user: {
            async findUnique({ where }) { return state.users.get(where.id) ?? null; },
          },
          order: {
            async findUnique() {
              return { id: 9007199254740993n, status: state.orderStatus, assignedDeliveryPartnerId: state.assignedPartnerId };
            },
            async updateMany(args) {
              calls.updates.push(args);
              if (failOrderUpdate || state.orderStatus !== args.where.status || state.assignedPartnerId !== args.where.assignedDeliveryPartnerId) return { count: 0 };
              state.assignedPartnerId = args.data.assignedDeliveryPartnerId;
              return { count: 1 };
            },
          },
          deliveryAssignment: {
            async findFirst() { return state.assignments[0] ?? null; },
            async create({ data }) {
              if (failCreate) throw new Error('private assignment storage error');
              const row = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', createdAt: new Date('2026-11-22T10:00:00.000Z'), respondedAt: null, acceptedAt: null, rejectionReason: null, ...data };
              state.assignments.push(row);
              calls.creates.push(row);
              return row;
            },
          },
        });
      } catch (error) {
        Object.assign(state, snapshot);
        throw error;
      }
    },
    order: {
      async count() { return 0; },
      async findMany() { return []; },
      async findUnique() { return null; },
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(database, { authenticate: auth.authenticate }));
  return { app, calls, state };
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, path, { role, method = 'GET', body } = {}) {
  const id = role === 'ADMIN' ? ADMIN : role === 'CUSTOMER' ? CUSTOMER : DELIVERY;
  const headers = { ...(role ? { authorization: `Bearer ${auth.issueToken(id, role)}` } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() };
}

test('Admin order listing paginates newest-first with deterministic ID tie-breaker and safe summaries', async () => {
  const { app, calls } = setup({ total: 23 });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/orders?page=2&limit=10', { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.pagination, { page: 2, limit: 10, total: 23, totalPages: 3 });
    assert.equal(response.json.data[0].id, '9007199254740993');
    assert.equal(response.json.data[0].customer.email, 'asha@example.test');
    assert.equal(response.json.data[0].item_count, 2);
    assert.equal(response.json.data[0].item_line_count, 1);
    assert.equal(response.json.data[0].is_group_order, true);
    assert.equal(response.json.data[0].household_id, '99');
    assert.deepEqual(calls.findMany[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    assert.equal('passwordHash' in response.json.data[0].customer, false);
  });
});

test('Admin listing searches order ID, customer name and email and applies exact supported filters', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    const byId = await request(base, '/api/admin/orders?q=81', { role: 'ADMIN' });
    assert.equal(byId.status, 200);
    assert.deepEqual(calls.findMany[0].where, { AND: [{ OR: [
      { customer: { is: { fullName: { contains: '81', mode: 'insensitive' } } } },
      { customer: { is: { email: { contains: '81', mode: 'insensitive' } } } },
      ...addressSearch('81'),
      { id: 81n },
    ] }] });
    await request(base, '/api/admin/orders?q=asha&status=placed&paymentMethod=COD&startDate=2026-11-01&endDate=2026-11-30', { role: 'ADMIN' });
    assert.deepEqual(calls.findMany[1].where, { AND: [
      { OR: [
        { customer: { is: { fullName: { contains: 'asha', mode: 'insensitive' } } } },
        { customer: { is: { email: { contains: 'asha', mode: 'insensitive' } } } },
        ...addressSearch('asha'),
      ] },
      { status: 'placed' },
      { paymentMethod: 'COD' },
      { createdAt: { gte: new Date('2026-11-01T00:00:00.000Z'), lt: new Date('2026-12-01T00:00:00.000Z') } },
    ] });
  });
});

test('Admin order listing rejects unsupported filters, malformed dates, and out-of-range IDs', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    for (const query of [
      '?page=0', '?limit=101', '?status=unknown', '?paymentMethod=wire', '?startDate=2026-02-30',
      '?endDate=2026-01-01&startDate=2026-01-02', '?q=9223372036854775808', '?offset=3',
    ]) assert.equal((await request(base, `/api/admin/orders${query}`, { role: 'ADMIN' })).status, 400);
    assert.equal(calls.findMany.length, 0);
  });
});

test('Admin order details preserve historical snapshots and expose safe payment and group context', async () => {
  const order = sampleOrder({
    paymentMethod: 'razorpay', paymentStatus: 'paid',
    householdId: null, householdName: null,
    razorpayCheckoutAttempt: { razorpayOrderId: 'order_safe_ref', razorpayPaymentId: 'pay_safe_ref', reconciliationData: [{ secret: 'hidden' }] },
    items: [
      { id: 4n, productId: 81n, productName: 'Name at purchase', quantity: 2, unitPrice: new Prisma.Decimal('10.10') },
      { id: 5n, productId: null, productName: 'Deleted product snapshot', quantity: 1, unitPrice: new Prisma.Decimal('3.00') },
    ],
  });
  const { app, calls } = setup({ orders: [order] });
  await withServer(app, async (base) => {
    const response = await request(base, `/api/admin/orders/${order.id}`, { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.customer.id, CUSTOMER);
    assert.equal(response.json.data.items[0].product_name, 'Name at purchase');
    assert.equal(response.json.data.items[0].line_total, '20.20');
    assert.equal(response.json.data.items[1].product_name, 'Deleted product snapshot');
    assert.equal(response.json.data.items[1].line_total, '3.00');
    assert.deepEqual(response.json.data.gateway_references, { razorpay_order_id: 'order_safe_ref', razorpay_payment_id: 'pay_safe_ref' });
    assert.equal(JSON.stringify(response.json).includes('reconciliationData'), false);
    assert.equal(JSON.stringify(response.json).includes('hidden'), false);
    assert.equal(response.json.data.delivery_partner.full_name, 'Delivery Person');
    assert.deepEqual(response.json.data.delivery_address, order.deliveryAddressSnapshot);
    const select = calls.findUnique[0].select;
    assert.equal(select.items.select.productName, true);
    assert.equal(select.items.select.product, undefined, 'detail is sourced from the order item snapshot, not current product data');
  });
});

test('Admin order details validate ID and return 404 for missing order', async () => {
  const { app } = setup({ orders: [] });
  await withServer(app, async (base) => {
    assert.equal((await request(base, '/api/admin/orders/not-a-number', { role: 'ADMIN' })).status, 400);
    assert.equal((await request(base, '/api/admin/orders/123', { role: 'ADMIN' })).status, 404);
  });
});

test('Admin order reads reject unauthenticated and non-Admin roles', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const path of ['/api/admin/orders', '/api/admin/orders/9007199254740993']) {
      assert.equal((await request(base, path)).status, 401);
      assert.equal((await request(base, path, { role: 'CUSTOMER' })).status, 403);
      assert.equal((await request(base, path, { role: 'DELIVERY_PARTNER' })).status, 403);
      assert.notEqual((await request(base, path, { role: 'ADMIN' })).status, 403);
    }
    const statusPath = '/api/admin/orders/9007199254740993/status';
    const statusBody = { status: 'preparing', expectedStatus: 'placed', reason: 'accepted' };
    assert.equal((await request(base, statusPath, { method: 'PATCH', body: statusBody })).status, 401);
    assert.equal((await request(base, statusPath, { role: 'CUSTOMER', method: 'PATCH', body: statusBody })).status, 403);
    assert.equal((await request(base, statusPath, { role: 'DELIVERY_PARTNER', method: 'PATCH', body: statusBody })).status, 403);
  });
});

test('Admin order database failures return safe errors', async () => {
  const list = setup({ fail: 'findMany' });
  await withServer(list.app, async (base) => {
    const response = await request(base, '/api/admin/orders', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private database details/);
  });
  const details = setup({ fail: 'findUnique' });
  await withServer(details.app, async (base) => {
    const response = await request(base, '/api/admin/orders/9007199254740993', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private database details/);
  });
});

test('Admin can transition only placed to preparing and history uses the authenticated actor', async () => {
  const { app, calls, state } = setupTransition();
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/orders/9007199254740993/status', {
      role: 'ADMIN',
      method: 'PATCH',
      body: { status: 'preparing', expectedStatus: 'placed', reason: '  Accepted for prep  ' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.status, 'preparing');
    assert.equal(response.json.data.history.actorUserId, ADMIN);
    assert.equal(response.json.data.history.actorRole, 'ADMIN');
    assert.equal(response.json.data.history.reason, 'Accepted for prep');
    assert.equal(state.status, 'preparing');
    assert.deepEqual(calls.orderUpdates[0], {
      where: { id: 9007199254740993n, status: 'placed' },
      data: { status: 'preparing' },
    });
    assert.equal(calls.history.length, 1);
  });
});

test('Admin status transition rejects missing, unknown, blank, and unsupported transition fields', async () => {
  const { app, calls, state } = setupTransition();
  await withServer(app, async (base) => {
    const invalidBodies = [
      {},
      { status: 'preparing', expectedStatus: 'placed' },
      { status: 'preparing', expectedStatus: 'placed', reason: '   ' },
      { status: 'preparing', expectedStatus: 'placed', reason: 'reason', actorUserId: CUSTOMER },
    ];
    for (const body of invalidBodies) {
      assert.equal((await request(base, '/api/admin/orders/9007199254740993/status', {
        role: 'ADMIN', method: 'PATCH', body,
      })).status, 400);
    }
    const unsupported = await request(base, '/api/admin/orders/9007199254740993/status', {
      role: 'ADMIN', method: 'PATCH',
      body: { status: 'out_for_delivery', expectedStatus: 'preparing', reason: 'not allowed yet' },
    });
    assert.equal(unsupported.status, 409);
    assert.equal(state.status, 'placed');
    assert.equal(calls.orderUpdates.length, 0);
    assert.equal(calls.history.length, 0);
  });
});

test('Admin status transition returns 409 when the stored status differs from expectedStatus', async () => {
  const { app, calls, state } = setupTransition({ status: 'preparing' });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/orders/9007199254740993/status', {
      role: 'ADMIN', method: 'PATCH',
      body: { status: 'preparing', expectedStatus: 'placed', reason: 'accepted' },
    });
    assert.equal(response.status, 409);
    assert.equal(state.status, 'preparing');
    assert.equal(calls.orderUpdates.length, 0);
    assert.equal(calls.history.length, 0);
  });
});

test('Admin status history insertion failures return a safe error', async () => {
  const { app, state } = setupTransition({ failHistory: true });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/orders/9007199254740993/status', {
      role: 'ADMIN', method: 'PATCH',
      body: { status: 'preparing', expectedStatus: 'placed', reason: 'accepted' },
    });
    assert.equal(response.status, 500);
    assert.equal(state.status, 'placed');
    assert.doesNotMatch(JSON.stringify(response.json), /private history storage detail/);
  });
});

const assignmentPath = '/api/admin/orders/9007199254740993/assign-delivery-partner';
const assignmentBody = { deliveryPartnerId: DELIVERY, expectedStatus: 'preparing' };

test('Admin assignment creates a pending record and synchronizes the order assignee', async () => {
  const { app, calls, state } = setupAssignment();
  await withServer(app, async (base) => {
    const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body: assignmentBody });
    assert.equal(response.status, 201);
    assert.deepEqual(response.json.data.order, { id: '9007199254740993', status: 'preparing' });
    assert.deepEqual(response.json.data.deliveryPartner, { id: DELIVERY, fullName: 'Delivery User' });
    assert.equal(response.json.data.assignment.status, 'PENDING');
    assert.equal(response.json.data.assignedBy, ADMIN);
    assert.equal(state.assignedPartnerId, DELIVERY);
    assert.equal(state.assignments.length, 1);
    assert.equal(calls.creates[0].adminUserId, ADMIN);
    assert.equal(calls.creates[0].deliveryPartnerId, DELIVERY);
  });
});

test('Admin assignment validates request fields and requires Admin authorization', async () => {
  const { app, calls } = setupAssignment();
  await withServer(app, async (base) => {
    assert.equal((await request(base, assignmentPath, { method: 'POST', body: assignmentBody })).status, 401);
    assert.equal((await request(base, assignmentPath, { role: 'CUSTOMER', method: 'POST', body: assignmentBody })).status, 403);
    assert.equal((await request(base, assignmentPath, { role: 'DELIVERY_PARTNER', method: 'POST', body: assignmentBody })).status, 403);
    for (const body of [
      {},
      { deliveryPartnerId: 'invalid', expectedStatus: 'preparing' },
      { deliveryPartnerId: DELIVERY, expectedStatus: 'placed' },
      { ...assignmentBody, adminUserId: CUSTOMER },
    ]) {
      const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body });
      assert.ok([400, 409].includes(response.status));
    }
    assert.equal(calls.creates.length, 0);
  });
});

test('Admin assignment rejects missing orders and ineligible order statuses', async () => {
  for (const [options, expected] of [[{ orderExists: false }, 404], [{ status: 'cancelled' }, 409], [{ status: 'delivered' }, 409], [{ status: 'placed' }, 409]]) {
    const { app, calls, state } = setupAssignment(options);
    await withServer(app, async (base) => {
      const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body: assignmentBody });
      assert.equal(response.status, expected);
      assert.equal(calls.creates.length, 0);
      assert.equal(state.assignedPartnerId, options.assignedPartnerId ?? null);
    });
  }
});

test('Admin assignment requires an existing active Delivery Partner account', async () => {
  const scenarios = [
    [{}, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 404],
    [{ partnerOverrides: { role: 'CUSTOMER' } }, DELIVERY, 422],
    [{ partnerOverrides: { role: 'ADMIN' } }, DELIVERY, 422],
    [{ partnerOverrides: { isActive: false } }, DELIVERY, 409],
  ];
  for (const [options, partnerId, expected] of scenarios) {
    const { app, calls, state } = setupAssignment(options);
    await withServer(app, async (base) => {
      const response = await request(base, assignmentPath, {
        role: 'ADMIN', method: 'POST', body: { deliveryPartnerId: partnerId, expectedStatus: 'preparing' },
      });
      assert.equal(response.status, expected);
      assert.equal(calls.creates.length, 0);
      assert.equal(state.assignedPartnerId, null);
    });
  }
});

test('Admin assignment rejects an existing assigned partner or active assignment', async () => {
  for (const options of [{ assignedPartnerId: DELIVERY }, { activeAssignment: true }]) {
    const { app, calls } = setupAssignment(options);
    await withServer(app, async (base) => {
      const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body: assignmentBody });
      assert.equal(response.status, 409);
      assert.equal(calls.creates.length, 0);
    });
  }
});

test('Admin assignment transaction rolls back the order field if assignment insertion fails', async () => {
  const { app, calls, state } = setupAssignment({ failCreate: true });
  await withServer(app, async (base) => {
    const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body: assignmentBody });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private assignment storage error/);
    assert.equal(state.assignedPartnerId, null);
    assert.equal(state.assignments.length, 0);
    assert.equal(calls.updates.length, 1);
  });
});

test('Admin assignment does not create a record if the order compare-and-set fails', async () => {
  const { app, calls, state } = setupAssignment({ failOrderUpdate: true });
  await withServer(app, async (base) => {
    const response = await request(base, assignmentPath, { role: 'ADMIN', method: 'POST', body: assignmentBody });
    assert.equal(response.status, 409);
    assert.equal(state.assignedPartnerId, null);
    assert.equal(state.assignments.length, 0);
    assert.equal(calls.creates.length, 0);
  });
});
