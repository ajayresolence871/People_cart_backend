import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import { createDeliveryRouter } from '../src/modules/delivery/delivery.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'delivery-routes-test-secret';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const FOREIGN_PARTNER = '44444444-4444-4444-8444-444444444444';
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
    status: 'preparing',
    assignedDeliveryPartnerId: PARTNER,
    createdAt: new Date('2026-11-22T09:00:00.000Z'),
    totalAmount: new Prisma.Decimal('42.50'),
    paymentMethod: 'COD',
    paymentStatus: 'pending',
    householdId: 81n,
    householdName: 'The Family',
    deliveryAddressSnapshot: { tag: 'Home', area: 'Delivery street', phone_number: '+911234567890' },
    items: [{ id: 7n, productId: 9223372036854775800n, productName: 'Name at purchase', quantity: 2, unitPrice: new Prisma.Decimal('21.25') }],
    ...overrides,
  };
}

function assignment({ id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderId = 9007199254740993n, partnerId = PARTNER, status = 'PENDING', order = sampleOrder(), ...overrides } = {}) {
  return {
    id,
    orderId,
    deliveryPartnerId: partnerId,
    status,
    createdAt: new Date('2026-11-22T09:05:00.000Z'),
    respondedAt: status === 'PENDING' ? null : new Date('2026-11-22T09:10:00.000Z'),
    acceptedAt: status === 'ACCEPTED' ? new Date('2026-11-22T09:10:00.000Z') : null,
    pickedUpAt: null,
    deliveredAt: null,
    rejectionReason: status === 'REJECTED' ? 'Unavailable' : null,
    order,
    ...overrides,
  };
}

function setup({ assignments = [assignment()], fail = null, orderStatus = 'preparing', assignedPartnerId = PARTNER } = {}) {
  const state = { assignments: assignments.map((entry) => ({ ...entry })), orderStatus, assignedPartnerId, history: [] };
  const calls = { count: [], findMany: [], findFirst: [], raw: [] };
  const matchesWhere = (entry, where) => {
    const statusMatches = !where.status
      || (Array.isArray(where.status.in) ? where.status.in.includes(entry.status) : where.status === entry.status);
    const orderStatusMatches = !where.order?.status
      || (typeof where.order.status === 'string'
        ? entry.order.status === where.order.status
        : where.order.status.not !== undefined && entry.order.status !== where.order.status.not);
    const orderMatches = !where.order
      || (orderStatusMatches
        && (where.order.assignedDeliveryPartnerId === undefined || entry.order.assignedDeliveryPartnerId === where.order.assignedDeliveryPartnerId));
    const deliveredAtMatches = where.deliveredAt?.not === null ? entry.deliveredAt !== null : true;
    return entry.deliveryPartnerId === where.deliveryPartnerId && statusMatches && orderMatches && deliveredAtMatches;
  };
  const db = {
    deliveryAssignment: {
      async count({ where }) {
        calls.count.push(where);
        if (fail === 'count') throw new Error('private database detail');
        return state.assignments.filter((entry) => matchesWhere(entry, where)).length;
      },
      async findMany(args) {
        calls.findMany.push(args);
        if (fail === 'findMany') throw new Error('private database detail');
        return state.assignments
          .filter((entry) => matchesWhere(entry, args.where))
          .sort((a, b) => {
            if (args.orderBy[0].deliveredAt) {
              return b.deliveredAt - a.deliveredAt
                || b.order.createdAt - a.order.createdAt
                || b.createdAt - a.createdAt
                || b.id.localeCompare(a.id);
            }
            if (args.orderBy[0].order) return b.order.createdAt - a.order.createdAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id);
            return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
          })
          .slice(args.skip, args.skip + args.take);
      },
      async findFirst({ where }) {
        calls.findFirst.push(where);
        if (fail === 'findFirst') throw new Error('private database detail');
        return state.assignments
          .filter((entry) => entry.orderId === where.orderId && entry.deliveryPartnerId === where.deliveryPartnerId && (!where.status || where.status.in.includes(entry.status)))
          .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))[0] ?? null;
      },
      async updateMany({ where, data }) {
        const entry = state.assignments.find((candidate) => candidate.id === where.id && candidate.deliveryPartnerId === where.deliveryPartnerId && candidate.status === where.status && (where.pickedUpAt === undefined || candidate.pickedUpAt === where.pickedUpAt) && (where.deliveredAt === undefined || candidate.deliveredAt === where.deliveredAt));
        if (!entry) return { count: 0 };
        Object.assign(entry, data);
        return { count: 1 };
      },
      async findUnique({ where }) { return state.assignments.find((entry) => entry.id === where.id) ?? null; },
    },
    order: {
      async findUnique() { return { id: 9007199254740993n, status: state.orderStatus, assignedDeliveryPartnerId: state.assignedPartnerId }; },
      async updateMany({ where, data }) {
        if (state.orderStatus !== where.status || state.assignedPartnerId !== where.assignedDeliveryPartnerId) return { count: 0 };
        if (data.status) state.orderStatus = data.status;
        if (Object.hasOwn(data, 'assignedDeliveryPartnerId')) state.assignedPartnerId = data.assignedDeliveryPartnerId;
        return { count: 1 };
      },
    },
    async $transaction(callback) {
      return callback({
        async $queryRaw(strings) { calls.raw.push(strings.join('')); return [{ id: 9007199254740993n }]; },
        deliveryAssignment: db.deliveryAssignment,
        order: db.order,
        orderStatusHistory: {
          async create({ data }) {
            const entry = { id: BigInt(state.history.length + 1), createdAt: data.createdAt, ...data };
            state.history.push(entry);
            return entry;
          },
        },
      });
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/delivery', createDeliveryRouter(db, { authenticate: auth.authenticate }));
  return { app, calls, state };
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, path, { userId = PARTNER, role = 'DELIVERY_PARTNER', method = 'GET', body, token = true } = {}) {
  const headers = token ? { authorization: `Bearer ${auth.issueToken(userId, role)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() };
}

test('all Delivery Partner endpoints require an authenticated DELIVERY_PARTNER role', async () => {
  const { app } = setup();
  const endpoints = [
    ['/api/delivery/orders', 'GET'],
    ['/api/delivery/history', 'GET'],
    ['/api/delivery/orders/9007199254740993', 'GET'],
    ['/api/delivery/orders/9007199254740993/accept', 'POST'],
    ['/api/delivery/orders/9007199254740993/reject', 'POST'],
    ['/api/delivery/orders/9007199254740993/pickup', 'POST'],
    ['/api/delivery/orders/9007199254740993/out-for-delivery', 'POST'],
    ['/api/delivery/orders/9007199254740993/deliver', 'POST'],
  ];
  await withServer(app, async (base) => {
    for (const [path, method] of endpoints) {
      assert.equal((await request(base, path, { token: false, method })).status, 401);
      assert.equal((await request(base, path, { userId: CUSTOMER, role: 'CUSTOMER', method })).status, 403);
      assert.equal((await request(base, path, { userId: ADMIN, role: 'ADMIN', method })).status, 403);
    }
  });
});

test('assigned queue is scoped, paginated, stable, and excludes rejected and cancelled assignments', async () => {
  const pending = assignment({ createdAt: new Date('2026-11-22T09:06:00.000Z') });
  const accepted = assignment({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', orderId: 81n, status: 'ACCEPTED' });
  const rejected = assignment({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', orderId: 82n, status: 'REJECTED' });
  const cancelled = assignment({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', orderId: 83n, status: 'CANCELLED' });
  const otherPartner = assignment({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', orderId: 84n, partnerId: FOREIGN_PARTNER });
  const { app, calls } = setup({ assignments: [pending, accepted, rejected, cancelled, otherPartner] });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/delivery/orders?limit=1&page=1');
    assert.equal(response.status, 200);
    assert.equal(response.json.pagination.total, 2);
    assert.equal(response.json.data.length, 1);
    assert.deepEqual(response.json.pagination, { page: 1, limit: 1, total: 2, totalPages: 2 });
    const row = response.json.data[0];
    assert.equal(row.assignment.status, 'PENDING');
    assert.equal(row.order.id, '9007199254740993');
    assert.equal(row.order.householdId, '81');
    assert.equal(row.order.totalAmount, '42.50');
    assert.equal(row.order.items[0].productId, '9223372036854775800');
    assert.equal(row.order.items[0].lineTotal, '42.50');
    assert.equal(row.order.deliveryAddress.phone_number, '+911234567890');
    assert.equal(JSON.stringify(row).includes('passwordHash'), false);
    assert.deepEqual(calls.findMany[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    assert.equal(calls.findMany[0].where.deliveryPartnerId, PARTNER);
    assert.deepEqual(calls.findMany[0].where.status.in, ['PENDING', 'ACCEPTED']);
    assert.equal((await request(base, '/api/delivery/orders?page=0')).status, 400);
    assert.equal((await request(base, '/api/delivery/orders?partnerId=' + FOREIGN_PARTNER)).status, 400);
  });
});

test('delivery history returns only this partner’s delivered orders with validated pagination and safe snapshots', async () => {
  const deliveredCod = assignment({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orderId: 101n,
    status: 'ACCEPTED',
    createdAt: new Date('2026-11-22T10:00:00Z'),
    pickedUpAt: new Date('2026-11-22T10:30:00Z'),
    deliveredAt: new Date('2026-11-22T11:00:00Z'),
    order: sampleOrder({ id: 101n, status: 'delivered', createdAt: new Date('2026-11-22T09:00:00Z'), assignedDeliveryPartnerId: PARTNER, householdId: null, householdName: null }),
  });
  const deliveredGroupRazorpay = assignment({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    orderId: 102n,
    status: 'ACCEPTED',
    createdAt: new Date('2026-11-22T12:00:00Z'),
    pickedUpAt: new Date('2026-11-22T12:30:00Z'),
    deliveredAt: new Date('2026-11-22T13:00:00Z'),
    order: sampleOrder({ id: 102n, status: 'delivered', createdAt: new Date('2026-11-22T11:00:00Z'), assignedDeliveryPartnerId: PARTNER, paymentMethod: 'razorpay', paymentStatus: 'paid' }),
  });
  const pending = assignment({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', orderId: 103n });
  const acceptedOpen = assignment({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', orderId: 104n, status: 'ACCEPTED', order: sampleOrder({ id: 104n, status: 'preparing' }) });
  const rejectedDelivered = assignment({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', orderId: 105n, status: 'REJECTED', order: sampleOrder({ id: 105n, status: 'delivered' }) });
  const foreignDelivered = assignment({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', orderId: 106n, partnerId: FOREIGN_PARTNER, status: 'ACCEPTED', order: sampleOrder({ id: 106n, status: 'delivered', assignedDeliveryPartnerId: FOREIGN_PARTNER }) });
  const { app, calls } = setup({ assignments: [deliveredCod, deliveredGroupRazorpay, pending, acceptedOpen, rejectedDelivered, foreignDelivered] });
  await withServer(app, async (base) => {
    const firstPage = await request(base, '/api/delivery/history?page=1&limit=1');
    assert.equal(firstPage.status, 200);
    assert.deepEqual(firstPage.json.pagination, { page: 1, limit: 1, total: 2, totalPages: 2 });
    assert.equal(firstPage.json.data.length, 1);
    assert.equal(firstPage.json.data[0].assignment.id, deliveredGroupRazorpay.id);
    assert.equal(firstPage.json.data[0].order.id, '102');
    assert.equal(firstPage.json.data[0].order.status, 'delivered');
    assert.equal(firstPage.json.data[0].order.paymentMethod, 'razorpay');
    assert.equal(firstPage.json.data[0].order.paymentStatus, 'paid');
    assert.equal(firstPage.json.data[0].assignment.pickedUpAt, deliveredGroupRazorpay.pickedUpAt.toISOString());
    assert.equal(firstPage.json.data[0].assignment.deliveredAt, deliveredGroupRazorpay.deliveredAt.toISOString());
    assert.equal(firstPage.json.data[0].order.householdId, '81');
    assert.equal(firstPage.json.data[0].order.items[0].productName, 'Name at purchase');
    const secondPage = await request(base, '/api/delivery/history?page=2&limit=1');
    assert.equal(secondPage.json.data[0].assignment.id, deliveredCod.id);
    assert.equal(secondPage.json.data[0].order.paymentMethod, 'COD');
    assert.equal(secondPage.json.data[0].order.householdId, null);
    assert.equal(JSON.stringify(firstPage.json).includes('passwordHash'), false);
    assert.equal(JSON.stringify(firstPage.json).includes('razorpaySignature'), false);
    assert.deepEqual(calls.findMany[0].where, {
      deliveryPartnerId: PARTNER,
      status: 'ACCEPTED',
      deliveredAt: { not: null },
      order: { status: 'delivered', assignedDeliveryPartnerId: PARTNER },
    });
    assert.deepEqual(calls.findMany[0].orderBy, [
      { deliveredAt: 'desc' },
      { order: { createdAt: 'desc' } },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
    for (const query of ['page=0', 'limit=101', 'page=abc', 'partnerId=' + FOREIGN_PARTNER]) {
      assert.equal((await request(base, `/api/delivery/history?${query}`)).status, 400);
    }
  });
});

test('delivery history returns an empty paginated result when there are no completed orders', async () => {
  const { app } = setup({ assignments: [] });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/delivery/history');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data, []);
    assert.deepEqual(response.json.pagination, { page: 1, limit: 20, total: 0, totalPages: 0 });
  });
});

test('order details query scopes by order ID and authenticated partner and hides foreign assignments', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    const response = await request(base, '/api/delivery/orders/9007199254740993');
    assert.equal(response.status, 200);
    assert.equal(response.json.data.order.items[0].productName, 'Name at purchase');
    assert.deepEqual(calls.findFirst[0], {
      orderId: 9007199254740993n,
      deliveryPartnerId: PARTNER,
      status: { in: ['PENDING', 'ACCEPTED'] },
      order: { status: { not: 'delivered' } },
    });
    const foreign = await request(base, '/api/delivery/orders/9007199254740993', { userId: FOREIGN_PARTNER });
    assert.equal(foreign.status, 404);
    assert.equal((await request(base, '/api/delivery/orders/not-an-id')).status, 400);
  });
});

test('partner accepts a pending assignment once and does not change order status', async () => {
  const { app, state } = setup();
  await withServer(app, async (base) => {
    const accepted = await request(base, '/api/delivery/orders/9007199254740993/accept', { method: 'POST' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.data.status, 'ACCEPTED');
    assert.equal(accepted.json.data.orderStatus, 'preparing');
    assert.ok(accepted.json.data.acceptedAt);
    assert.equal(state.orderStatus, 'preparing');
    const repeated = await request(base, '/api/delivery/orders/9007199254740993/accept', { method: 'POST' });
    assert.equal(repeated.status, 409);
  });
});

test('partner rejects only pending assignments, validates reason, and retains the rejection', async () => {
  const { app, state } = setup();
  await withServer(app, async (base) => {
    const path = '/api/delivery/orders/9007199254740993/reject';
    for (const body of [{}, { reason: '   ' }, { reason: 'Unavailable', extra: true }]) {
      assert.equal((await request(base, path, { method: 'POST', body })).status, 400);
    }
    const rejected = await request(base, path, { method: 'POST', body: { reason: '  Unable to deliver  ' } });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.data.status, 'REJECTED');
    assert.equal(rejected.json.data.rejectionReason, 'Unable to deliver');
    assert.equal(state.assignedPartnerId, null);
    assert.equal(state.assignments[0].status, 'REJECTED');
    const repeated = await request(base, path, { method: 'POST', body: { reason: 'again' } });
    assert.equal(repeated.status, 409);
  });
});

test('partner cannot accept or reject an assignment owned by another partner', async () => {
  const foreign = assignment({ partnerId: FOREIGN_PARTNER });
  const { app, state } = setup({ assignments: [foreign] });
  await withServer(app, async (base) => {
    assert.equal((await request(base, '/api/delivery/orders/9007199254740993/accept', { method: 'POST' })).status, 404);
    assert.equal((await request(base, '/api/delivery/orders/9007199254740993/reject', { method: 'POST', body: { reason: 'No' } })).status, 404);
    assert.equal(state.assignments[0].status, 'PENDING');
    assert.equal(state.assignedPartnerId, PARTNER);
  });
});

test('reassignment to the same partner responds to the newest assignment, not rejected history', async () => {
  const oldRejected = assignment({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    status: 'REJECTED',
    createdAt: new Date('2026-11-22T09:00:00.000Z'),
  });
  const currentPending = assignment({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    status: 'PENDING',
    createdAt: new Date('2026-11-22T10:00:00.000Z'),
  });
  const { app, state } = setup({ assignments: [oldRejected, currentPending] });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/delivery/orders/9007199254740993/accept', { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.assignmentId, currentPending.id);
    assert.equal(state.assignments[0].status, 'REJECTED');
    assert.equal(state.assignments[1].status, 'ACCEPTED');
  });
});

test('partner response rejects orders that are no longer preparing or assigned to the partner', async () => {
  for (const [orderStatus, assignedPartnerId] of [['cancelled', PARTNER], ['preparing', null]]) {
    const { app, state } = setup({ orderStatus, assignedPartnerId });
    await withServer(app, async (base) => {
      const response = await request(base, '/api/delivery/orders/9007199254740993/accept', { method: 'POST' });
      assert.equal(response.status, 409);
      assert.equal(state.assignments[0].status, 'PENDING');
    });
  }
});

test('pickup requires acceptance, succeeds once, and out-for-delivery requires pickup', async () => {
  const { app, state } = setup();
  await withServer(app, async (base) => {
    const pickupPath = '/api/delivery/orders/9007199254740993/pickup';
    const outPath = '/api/delivery/orders/9007199254740993/out-for-delivery';
    assert.equal((await request(base, pickupPath, { method: 'POST' })).status, 409);
    assert.equal((await request(base, outPath, { method: 'POST' })).status, 409);
    state.assignments[0].status = 'ACCEPTED';
    state.assignments[0].acceptedAt = new Date();
    const picked = await request(base, pickupPath, { method: 'POST' });
    assert.equal(picked.status, 200);
    assert.ok(picked.json.data.pickedUpAt);
    assert.equal((await request(base, pickupPath, { method: 'POST' })).status, 409);
    const transitioned = await request(base, outPath, { method: 'POST' });
    assert.equal(transitioned.status, 200);
    assert.equal(transitioned.json.data.previousStatus, 'preparing');
    assert.equal(transitioned.json.data.status, 'out_for_delivery');
    assert.equal(transitioned.json.data.actorRole, 'DELIVERY_PARTNER');
    assert.equal(state.orderStatus, 'out_for_delivery');
    assert.equal(state.history.length, 1);
  });
});

test('delivery completion requires out-for-delivery and records delivered once', async () => {
  const accepted = assignment({ status: 'ACCEPTED', pickedUpAt: new Date('2026-11-22T09:10:00.000Z') });
  const { app, state } = setup({ assignments: [accepted], orderStatus: 'out_for_delivery' });
  await withServer(app, async (base) => {
    const path = '/api/delivery/orders/9007199254740993/deliver';
    const completed = await request(base, path, { method: 'POST' });
    assert.equal(completed.status, 200);
    assert.equal(completed.json.data.previousStatus, 'out_for_delivery');
    assert.equal(completed.json.data.status, 'delivered');
    assert.equal(completed.json.data.reason, 'Delivery partner confirmed delivery');
    assert.equal(state.orderStatus, 'delivered');
    assert.equal(state.history[0].actorUserId, PARTNER);
    assert.equal(state.history[0].actorRole, 'DELIVERY_PARTNER');
    assert.equal(state.history[0].previousStatus, 'out_for_delivery');
    assert.equal(state.history[0].newStatus, 'delivered');
    assert.equal((await request(base, path, { method: 'POST' })).status, 409);
  });
});
