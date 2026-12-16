import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-inventory-test-secret';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const DELIVERY = '33333333-3333-4333-8333-333333333333';
const previousSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const auth = createTestAuthentication(SECRET);

after(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

function setup({ stock = 10, failAudit = false, failHistory = false } = {}) {
  const state = {
    product: { id: 5n, stockQuantity: stock },
    adjustments: [],
  };
  const calls = { updateMany: [], adjustmentCreate: [] };
  const db = {
    product: {
      async findUnique({ where }) { return where.id === state.product.id ? { ...state.product } : null; },
    },
    inventoryAdjustment: {
      async count({ where }) {
        if (failHistory) throw new Error('private database details');
        return state.adjustments.filter((entry) => entry.productId === where.productId).length;
      },
      async findMany({ where, skip, take }) {
        if (failHistory) throw new Error('private database details');
        return state.adjustments.filter((entry) => entry.productId === where.productId)
          .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
          .slice(skip, skip + take)
          .map((entry) => ({ ...entry, admin: { id: entry.adminUserId, fullName: 'Inventory Admin' } }));
      },
    },
    async $transaction(callback) {
      const draft = { product: { ...state.product }, adjustments: [...state.adjustments] };
      const tx = {
        product: {
          async findUnique({ where }) { return where.id === draft.product.id ? { stockQuantity: draft.product.stockQuantity } : null; },
          async updateMany({ where, data }) {
            calls.updateMany.push({ where, data });
            if (where.id !== draft.product.id || where.stockQuantity !== draft.product.stockQuantity) return { count: 0 };
            draft.product.stockQuantity = data.stockQuantity;
            return { count: 1 };
          },
        },
        inventoryAdjustment: {
          async create({ data }) {
            calls.adjustmentCreate.push(data);
            if (failAudit) throw new Error('private database details');
            const row = { id: `adjustment-${draft.adjustments.length + 1}`, ...data, createdAt: new Date(Date.now() + draft.adjustments.length) };
            draft.adjustments.push(row);
            return row;
          },
        },
      };
      const result = await callback(tx);
      state.product = draft.product;
      state.adjustments = draft.adjustments;
      return result;
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(db, { authenticate: auth.authenticate }));
  return { app, state, calls };
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, path, { role, method = 'GET', body } = {}) {
  const userId = role === 'ADMIN' ? ADMIN : role === 'CUSTOMER' ? CUSTOMER : DELIVERY;
  const headers = role ? { authorization: `Bearer ${auth.issueToken(userId, role)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

test('Admin stock increase and decrease are attributed to req.user and audited', async () => {
  const { app, state, calls } = setup({ stock: 10 });
  await withServer(app, async (base) => {
    const increase = await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN', method: 'POST', body: { type: 'INCREASE', quantity: 4, reason: 'Restock' } });
    assert.equal(increase.status, 201);
    assert.equal(increase.json.data.stock_quantity, 14);
    assert.equal(increase.json.data.adjustment.admin_id, ADMIN);
    assert.equal(calls.adjustmentCreate[0].adminUserId, ADMIN);
    const decrease = await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN', method: 'POST', body: { type: 'DECREASE', quantity: 3, reason: 'Damaged' } });
    assert.equal(decrease.json.data.stock_quantity, 11);
    assert.equal(state.adjustments.length, 2);
    assert.equal(state.adjustments[1].quantityDifference, -3);
  });
});

test('Stock adjustment validates type, positive quantity, reason, existence, insufficient stock and overflow', async () => {
  const { app } = setup({ stock: 2 });
  await withServer(app, async (base) => {
    for (const body of [
      { type: 'DECREASE', quantity: 3, reason: 'Not available' },
      { type: 'INCREASE', quantity: 0, reason: 'Zero' },
      { type: 'INCREASE', quantity: -1, reason: 'Negative' },
      { type: 'SIDEWAYS', quantity: 1, reason: 'Invalid' },
      { type: 'INCREASE', quantity: 1, reason: ' ' },
      { type: 'INCREASE', quantity: 1 },
      { type: 'INCREASE', quantity: 1, reason: 'Extra', previousStockQuantity: 2 },
    ]) {
      const response = await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN', method: 'POST', body });
      assert.ok([400, 409].includes(response.status));
    }
    assert.equal((await request(base, '/api/admin/products/999/inventory-adjustments', { role: 'ADMIN', method: 'POST', body: { type: 'INCREASE', quantity: 1, reason: 'Missing product' } })).status, 404);
  });
  const overflow = setup({ stock: 2147483647 });
  await withServer(overflow.app, async (base) => {
    assert.equal((await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN', method: 'POST', body: { type: 'INCREASE', quantity: 1, reason: 'Overflow' } })).status, 400);
  });
});

test('Audit insertion failure rolls back the stock update', async () => {
  const { app, state } = setup({ stock: 8, failAudit: true });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN', method: 'POST', body: { type: 'INCREASE', quantity: 5, reason: 'Rollback test' } });
    assert.equal(response.status, 500);
    assert.equal(state.product.stockQuantity, 8);
    assert.equal(state.adjustments.length, 0);
    assert.doesNotMatch(JSON.stringify(response.json), /private database details/);
  });
});

test('Inventory history is newest first, paginated and exposes only safe Admin identity fields', async () => {
  const { app, state } = setup();
  state.adjustments = [
    { id: 'a', productId: 5n, adminUserId: ADMIN, previousStockQuantity: 10, newStockQuantity: 12, quantityDifference: 2, reason: 'one', createdAt: new Date('2026-01-01T00:00:00Z') },
    { id: 'b', productId: 5n, adminUserId: ADMIN, previousStockQuantity: 12, newStockQuantity: 9, quantityDifference: -3, reason: 'two', createdAt: new Date('2026-01-02T00:00:00Z') },
  ];
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/5/inventory-adjustments?limit=1&page=1', { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data[0].id, 'b');
    assert.equal(response.json.data[0].admin.name, 'Inventory Admin');
    assert.equal(response.json.data[0].admin.id, ADMIN);
    assert.equal('passwordHash' in response.json.data[0].admin, false);
    assert.deepEqual(response.json.pagination, { page: 1, limit: 1, total: 2, totalPages: 2 });
    assert.equal((await request(base, '/api/admin/products/999/inventory-adjustments', { role: 'ADMIN' })).status, 404);
  });
});

test('Inventory endpoints reject missing token and non-Admin roles', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const [path, method, body] of [
      ['/api/admin/products/5/inventory-adjustments', 'POST', { type: 'INCREASE', quantity: 1, reason: 'test' }],
      ['/api/admin/products/5/inventory-adjustments', 'GET'],
    ]) {
      assert.equal((await request(base, path, { method, body })).status, 401);
      assert.equal((await request(base, path, { role: 'CUSTOMER', method, body })).status, 403);
      assert.equal((await request(base, path, { role: 'DELIVERY_PARTNER', method, body })).status, 403);
    }
  });
});

test('Database history errors are returned without internal details', async () => {
  const { app } = setup({ failHistory: true });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/5/inventory-adjustments', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private database details/);
  });
});
