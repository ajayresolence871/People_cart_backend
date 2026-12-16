import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { createCustomerEventRouter } from '../src/modules/customer-event/customer-event.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'customer-event-tests';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const previousSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const auth = createTestAuthentication(SECRET);
const customerToken = auth.issueToken(CUSTOMER, 'CUSTOMER');
after(() => { if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret; });

async function withServer(database, run) {
  const app = express(); app.use(express.json());
  app.use('/api/customer-events', createCustomerEventRouter(database, { authenticate: auth.authenticate }));
  const server = app.listen(0); await once(server, 'listening');
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('authenticated customer event derives user ID from JWT and normalizes search', async () => {
  let saved;
  const database = { customerEvent: { async create({ data }) { saved = data; return { id: 9007199254740993n, eventType: data.eventType, createdAt: new Date('2026-11-18T10:00:00Z') }; } } };
  await withServer(database, async (base) => {
    const response = await fetch(`${base}/api/customer-events`, { method: 'POST', headers: { Authorization: `Bearer ${customerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ eventType: 'search', searchTerm: '  Fresh   Milk ', resultsCount: 2, userId: 'attacker' }) });
    assert.equal(response.status, 400); // userId is deliberately not an accepted field
    const valid = await fetch(`${base}/api/customer-events`, { method: 'POST', headers: { Authorization: `Bearer ${customerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ eventType: 'search', searchTerm: '  Fresh   Milk ', resultsCount: 2 }) });
    assert.equal(valid.status, 201);
    assert.equal(saved.userId, CUSTOMER);
    assert.equal(saved.searchTerm, 'fresh milk');
    assert.equal((await valid.json()).data.id, '9007199254740993');
  });
});

test('customer event rejects unauthenticated access and invalid product IDs', async () => {
  await withServer({ product: { async findUnique() { return null; } } }, async (base) => {
    const unauthenticated = await fetch(`${base}/api/customer-events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventType: 'product_view', productId: '3' }) });
    assert.equal(unauthenticated.status, 401);
    const invalid = await fetch(`${base}/api/customer-events`, { method: 'POST', headers: { Authorization: `Bearer ${customerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ eventType: 'product_view', productId: '3.1' }) });
    assert.equal(invalid.status, 400);
  });
});
