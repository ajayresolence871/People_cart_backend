import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-operations-tests';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const previousSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const auth = createTestAuthentication(SECRET);
const adminToken = auth.issueToken(ADMIN, 'ADMIN');
const customerToken = auth.issueToken(CUSTOMER, 'CUSTOMER');
after(() => { if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret; });

async function withServer(database, run) {
  const app = express();
  app.use('/api/admin', createAdminRouter(database, { authenticate: auth.authenticate }));
  const server = app.listen(0);
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('Admin dashboard summary uses backend PostgreSQL aggregates and local day bounds', async () => {
  const calls = [];
  const database = {
    order: {
      async count(args) { calls.push(args); return args?.where?.status === 'placed' ? 2 : 4; },
      async findMany() { return [{ totalAmount: new Prisma.Decimal('23.50'), status: 'placed' }, { totalAmount: new Prisma.Decimal('4.00'), status: 'cancelled' }]; },
    },
    async $queryRaw() { return [{ day: '2026-11-18', count: 3 }]; },
  };
  await withServer(database, async (base) => {
    const query = new URLSearchParams({ from: '2026-11-12T18:30:00.000Z', to: '2026-11-19T18:30:00.000Z', dayStart: '2026-11-17T18:30:00.000Z', dayEnd: '2026-11-18T18:30:00.000Z', timezoneOffsetMinutes: '330' });
    const response = await fetch(`${base}/api/admin/dashboard/summary?${query}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.total_orders, 4);
    assert.equal(body.data.orders_today, 2);
    assert.equal(body.data.non_cancelled_order_value_today, '23.50');
    assert.equal(body.data.orders_by_status.placed, 2);
    assert.ok(calls.length >= 6);
  });
});

test('Admin operations require a validated ADMIN role', async () => {
  await withServer({}, async (base) => {
    assert.equal((await fetch(`${base}/api/admin/delivery-partners`)).status, 401);
    assert.equal((await fetch(`${base}/api/admin/delivery-partners`, { headers: { Authorization: `Bearer ${customerToken}` } })).status, 403);
  });
});

test('delivery partner list returns only active partner-safe fields', async () => {
  const database = { user: { async findMany(args) { assert.deepEqual(args.where, { role: 'DELIVERY_PARTNER', isActive: true }); return [{ id: 'partner-id', fullName: 'Courier', passwordHash: 'never-return' }]; } } };
  await withServer(database, async (base) => {
    const response = await fetch(`${base}/api/admin/delivery-partners`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(body.data, [{ id: 'partner-id', full_name: 'Courier' }]);
    assert.equal(JSON.stringify(body).includes('never-return'), false);
  });
});

test('customer behavior analytics applies the requested range and aggregates stored event types', async () => {
  const calls = [];
  const database = {
    customerEvent: {
      async groupBy(args) {
        calls.push(args);
        if (args.by[0] === 'eventType') return [
          { eventType: 'product_view', _count: { _all: 4 } },
          { eventType: 'add_to_cart', _count: { _all: 2 } },
          { eventType: 'search', _count: { _all: 3 } },
          { eventType: 'checkout_completed', _count: { _all: 1 } },
        ];
        if (args.by[0] === 'productId') return args.where.eventType === 'product_view'
          ? [{ productId: 9007199254740993n, _count: { _all: 4 } }]
          : [{ productId: 9007199254740993n, _count: { _all: 2 } }];
        if (args.by[0] === 'searchTerm') return args.where.resultsCount === 0
          ? [{ searchTerm: 'missing item', _count: { _all: 2 } }]
          : [{ searchTerm: 'milk', _count: { _all: 3 } }];
        return [];
      },
      async count(args) { assert.equal(args.where.resultsCount, 0); return 2; },
    },
    product: { async findMany(args) {
      assert.deepEqual(args.where.id.in, [9007199254740993n]);
      return [{ id: 9007199254740993n, name: 'Milk', imageUrl: null }];
    } },
    async $queryRaw() { return [{ hour: 9, count: 5 }]; },
  };
  await withServer(database, async (base) => {
    const query = new URLSearchParams({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z', timezoneOffsetMinutes: '330' });
    const response = await fetch(`${base}/api/admin/analytics/customer-behavior?${query}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.product_views, 4);
    assert.equal(body.data.add_to_cart_events, 2);
    assert.equal(body.data.searches, 3);
    assert.equal(body.data.completed_orders, 1);
    assert.equal(body.data.zero_result_searches, 2);
    assert.equal(body.data.most_viewed_products[0].product_id, '9007199254740993');
    assert.deepEqual(body.data.activity_by_hour, { 9: 5 });
    assert.ok(calls.every((call) => call.where.createdAt.gte.toISOString() === '2026-11-01T00:00:00.000Z' && call.where.createdAt.lt.toISOString() === '2026-11-08T00:00:00.000Z'));
  });
});

test('customer behavior analytics handles empty data, rejects invalid ranges and is Admin-only', async () => {
  const database = {
    customerEvent: { async groupBy() { return []; }, async count() { return 0; } },
    product: { async findMany() { return []; } },
    async $queryRaw() { return []; },
  };
  await withServer(database, async (base) => {
    const query = 'from=2026-11-01T00%3A00%3A00.000Z&to=2026-11-02T00%3A00%3A00.000Z';
    const forbidden = await fetch(`${base}/api/admin/analytics/customer-behavior?${query}`, { headers: { Authorization: `Bearer ${customerToken}` } });
    assert.equal(forbidden.status, 403);
    const invalid = await fetch(`${base}/api/admin/analytics/customer-behavior?from=nope&to=2026-11-02T00%3A00%3A00.000Z`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(invalid.status, 400);
    const response = await fetch(`${base}/api/admin/analytics/customer-behavior?${query}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.product_views, 0);
    assert.equal(body.data.searches, 0);
    assert.deepEqual(body.data.most_viewed_products, []);
    assert.deepEqual(body.data.top_search_terms, []);
  });
});
