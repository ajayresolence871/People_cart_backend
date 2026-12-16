import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { assertDisposableTestDatabase, prepareTestDatabaseEnvironment } from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const priorSecret = process.env.JWT_SECRET;
const secret = randomUUID();
process.env.JWT_SECRET = secret;
const [{ default: prisma }, { createAdminRouter }, { createCustomerEventRouter }, { createTestAuthentication }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/admin/admin.routes.js'),
  import('../src/modules/customer-event/customer-event.routes.js'),
  import('../test-support/auth.js'),
]);
const authentication = createTestAuthentication(secret);

after(async () => {
  if (priorSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = priorSecret;
  await prisma.$disconnect();
});

async function fixture() {
  const admin = await prisma.user.create({ data: { fullName: 'Analytics Admin', email: `${randomUUID()}@analytics.test`, passwordHash: 'integration-only', role: 'ADMIN' } });
  const customer = await prisma.user.create({ data: { fullName: 'Analytics Customer', email: `${randomUUID()}@analytics.test`, passwordHash: 'integration-only', role: 'CUSTOMER' } });
  const other = await prisma.user.create({ data: { fullName: 'Other Customer', email: `${randomUUID()}@analytics.test`, passwordHash: 'integration-only', role: 'CUSTOMER' } });
  const product = await prisma.product.create({ data: { name: `Analytics Product ${randomUUID()}`, price: '3.25', stockQuantity: 5, isAvailable: true } });
  return { admin, customer, other, product, adminToken: authentication.issueToken(admin.id, 'ADMIN'), customerToken: authentication.issueToken(customer.id, 'CUSTOMER') };
}

async function cleanup(data) {
  await prisma.customerEvent.deleteMany({ where: { userId: { in: [data.admin.id, data.customer.id, data.other.id] } } });
  await prisma.product.delete({ where: { id: data.product.id } });
  await prisma.user.deleteMany({ where: { id: { in: [data.admin.id, data.customer.id, data.other.id] } } });
}

async function withServer(callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(prisma, { authenticate: authentication.authenticate }));
  app.use('/api/customer-events', createCustomerEventRouter(prisma, { authenticate: authentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, token, path, { method = 'GET', body } = {}) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() };
}

test('PostgreSQL customer activity is JWT-owned and Admin analytics aggregates events within date filters', async () => {
  const data = await fixture();
  try {
    await withServer(async (base) => {
      const viewed = await request(base, data.customerToken, '/api/customer-events', { method: 'POST', body: { eventType: 'product_view', productId: data.product.id.toString() } });
      assert.equal(viewed.status, 201);
      const checkout = await request(base, data.customerToken, '/api/customer-events', { method: 'POST', body: { eventType: 'checkout_completed', orderId: '987654' } });
      // The endpoint accepts checkout events only for a persisted, owned order.
      assert.equal(checkout.status, 404);
      const start = new Date(Date.now() - 60_000);
      const end = new Date(Date.now() + 60_000);
      await prisma.customerEvent.createMany({ data: [
        { userId: data.customer.id, eventType: 'add_to_cart', productId: data.product.id.toString() },
        { userId: data.customer.id, eventType: 'search', searchTerm: 'unavailable item', resultsCount: 0 },
        { userId: data.other.id, eventType: 'product_view', productId: data.product.id.toString(), createdAt: new Date(Date.now() - 2 * 86400000) },
      ] });
      const query = new URLSearchParams({ from: start.toISOString(), to: end.toISOString() });
      const analytics = await request(base, data.adminToken, `/api/admin/analytics/customer-behavior?${query}`);
      assert.equal(analytics.status, 200);
      assert.equal(analytics.json.data.product_views, 1);
      assert.equal(analytics.json.data.add_to_cart_events, 1);
      assert.equal(analytics.json.data.zero_result_searches, 1);
      assert.equal(analytics.json.data.most_viewed_products[0].product_id, data.product.id.toString());
      assert.equal(analytics.json.data.zero_result_search_terms[0].term, 'unavailable item');
      const forbidden = await request(base, data.customerToken, `/api/admin/analytics/customer-behavior?${query}`);
      assert.equal(forbidden.status, 403);
    });
  } finally { await cleanup(data); }
});

test('PostgreSQL customer behavior analytics returns empty aggregates for an empty date range', async () => {
  const data = await fixture();
  try {
    await withServer(async (base) => {
      const query = new URLSearchParams({ from: '2001-01-01T00:00:00.000Z', to: '2001-01-02T00:00:00.000Z' });
      const response = await request(base, data.adminToken, `/api/admin/analytics/customer-behavior?${query}`);
      assert.equal(response.status, 200);
      assert.equal(response.json.data.product_views, 0);
      assert.equal(response.json.data.searches, 0);
      assert.deepEqual(response.json.data.most_viewed_products, []);
      assert.deepEqual(response.json.data.top_search_terms, []);
    });
  } finally { await cleanup(data); }
});
