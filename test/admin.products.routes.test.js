import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-products-test-secret';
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

function product(overrides = {}) {
  return {
    id: 9007199254740993n,
    name: 'Fresh Milk',
    description: null,
    price: new Prisma.Decimal('42.50'),
    imageUrl: 'https://example.test/milk.png',
    categoryId: 3n,
    stockQuantity: 7,
    maxPurchaseQuantity: null,
    isAvailable: false,
    createdAt: new Date('2026-11-16T12:00:00.000Z'),
    ...overrides,
  };
}

function setup({ products = [product()], total = products.length, category = { id: 3n, isActive: true }, fail = null, conflictStockUpdate = false } = {}) {
  const calls = { count: [], findMany: [], create: [], findUnique: [], update: [], updateMany: [] };
  const state = { products: products.map((row) => ({ ...row, category: row.category ?? { id: 3n, name: 'Dairy', imageUrl: null, isActive: true } })) };
  const db = {
    product: {
      async count(args) { calls.count.push(args); if (fail === 'count') throw new Error('private db details'); return total; },
      async findMany(args) { calls.findMany.push(args); if (fail === 'findMany') throw new Error('private db details'); return products; },
      async create(args) { calls.create.push(args); if (fail === 'create') throw new Error('private db details'); return product({ ...args.data, id: 44n, createdAt: new Date('2026-11-17T00:00:00.000Z') }); },
      async findUnique(args) {
        calls.findUnique.push(args);
        if (fail === 'findUnique') throw new Error('private db details');
        const row = state.products.find((item) => item.id === args.where.id);
        if (!row) return null;
        if (args.select) return { stockQuantity: row.stockQuantity };
        return row;
      },
      async update(args) {
        calls.update.push(args);
        if (fail === 'update') throw new Error('private db details');
        const row = state.products.find((item) => item.id === args.where.id);
        if (!row) throw Object.assign(new Error('Missing'), { code: 'P2025' });
        Object.assign(row, args.data);
        return row;
      },
      async updateMany(args) {
        calls.updateMany.push(args);
        if (fail === 'updateMany') throw new Error('private db details');
        const row = state.products.find((item) => item.id === args.where.id);
        if (conflictStockUpdate && row) row.stockQuantity -= 1;
        if (!row || row.stockQuantity !== args.where.stockQuantity) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    category: { async findUnique({ where }) { if (fail === 'category') throw new Error('private db details'); return category?.id === where.id ? category : null; } },
  };
  db.$transaction = async (callback) => callback(db);
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(db, { authenticate: auth.authenticate }));
  return { app, calls, state };
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, path, { role, method = 'GET', body } = {}) {
  const headers = {};
  if (role) headers.authorization = `Bearer ${auth.issueToken(role === 'ADMIN' ? ADMIN : role === 'CUSTOMER' ? CUSTOMER : DELIVERY, role)}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

test('Admin lists all products with stable pagination and filters', async () => {
  const { app, calls } = setup({ total: 21 });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products?page=2&limit=10&q=milk&categoryId=3&isAvailable=false', { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data[0].id, '9007199254740993');
    assert.equal(response.json.data[0].is_available, false);
    assert.deepEqual(response.json.pagination, { page: 2, limit: 10, total: 21, totalPages: 3 });
    assert.deepEqual(calls.findMany[0], {
      where: { categoryId: 3n, name: { contains: 'milk', mode: 'insensitive' }, isAvailable: false },
      orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 10, take: 10,
    });
  });
});

test('Admin creates a product with validated fields and a default available state', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products', {
      role: 'ADMIN', method: 'POST',
      body: { name: '  Bread ', price: '25.50', categoryId: '3', stockQuantity: 4, imageUrl: 'https://example.test/bread.png' },
    });
    assert.equal(response.status, 201);
    assert.equal(response.json.data.id, '44');
    assert.equal(response.json.data.is_available, true);
    assert.equal(calls.create[0].data.name, 'Bread');
    assert.equal(calls.create[0].data.price.toString(), '25.5');
    assert.equal(calls.create[0].data.categoryId, 3n);
    assert.equal(calls.create[0].data.isAvailable, true);
  });
});

test('Admin can configure and clear a positive per-order purchase limit', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    const created = await request(base, '/api/admin/products', {
      role: 'ADMIN', method: 'POST',
      body: { name: 'Milk', price: 25, categoryId: '3', maxPurchaseQuantity: 5 },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.max_purchase_quantity, 5);
    assert.equal(calls.create[0].data.maxPurchaseQuantity, 5);

    const updated = await request(base, '/api/admin/products/9007199254740993', {
      role: 'ADMIN', method: 'PATCH', body: { maxPurchaseQuantity: null },
    });
    assert.equal(updated.status, 200);
    assert.equal(calls.update[0].data.maxPurchaseQuantity, null);

    for (const invalid of [0, -1, 1.5, 2147483648, '5']) {
      const response = await request(base, '/api/admin/products', {
        role: 'ADMIN', method: 'POST', body: { name: 'Invalid', price: 1, maxPurchaseQuantity: invalid },
      });
      assert.equal(response.status, 400);
    }
  });
});

test('Admin endpoints reject unauthenticated and non-admin users', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    assert.equal((await request(base, '/api/admin/products')).status, 401);
    assert.equal((await request(base, '/api/admin/products', { role: 'CUSTOMER' })).status, 403);
    assert.equal((await request(base, '/api/admin/products', { role: 'DELIVERY_PARTNER' })).status, 403);
    assert.equal((await request(base, '/api/admin/products', { role: 'ADMIN' })).status, 200);
  });
});

test('Admin product input rejects invalid query, price, stock, unknown fields and unavailable categories', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const path of ['/api/admin/products?page=0', '/api/admin/products?limit=101', '/api/admin/products?categoryId=1.2', '/api/admin/products?isAvailable=yes', '/api/admin/products?sort=price']) {
      assert.equal((await request(base, path, { role: 'ADMIN' })).status, 400);
    }
    for (const body of [
      { name: 'Milk', price: 0 },
      { name: 'Milk', price: '1.999' },
      { name: 'Milk', price: 1, stockQuantity: -1 },
      { name: 'Milk', price: 1, id: '5' },
    ]) assert.equal((await request(base, '/api/admin/products', { role: 'ADMIN', method: 'POST', body })).status, 400);
  });
  const inactive = setup({ category: { id: 3n, isActive: false } });
  await withServer(inactive.app, async (base) => {
    assert.equal((await request(base, '/api/admin/products', { role: 'ADMIN', method: 'POST', body: { name: 'Milk', price: 1, categoryId: '3' } })).status, 400);
  });
  const missing = setup({ category: null });
  await withServer(missing.app, async (base) => {
    assert.equal((await request(base, '/api/admin/products', { role: 'ADMIN', method: 'POST', body: { name: 'Milk', price: 1, categoryId: '3' } })).status, 404);
  });
});

test('Prisma failures return generic errors without database details', async () => {
  const listing = setup({ fail: 'findMany' });
  await withServer(listing.app, async (base) => {
    const response = await request(base, '/api/admin/products', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private db details/);
  });
  const creating = setup({ fail: 'create' });
  await withServer(creating.app, async (base) => {
    const response = await request(base, '/api/admin/products', { role: 'ADMIN', method: 'POST', body: { name: 'Milk', price: 10 } });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private db details/);
  });
  const details = setup({ fail: 'findUnique' });
  await withServer(details.app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private db details/);
  });
  const updating = setup({ fail: 'update' });
  await withServer(updating.app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN', method: 'PATCH', body: { name: 'Updated' } });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private db details/);
  });
  const availability = setup({ fail: 'update' });
  await withServer(availability.app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993/availability', { role: 'ADMIN', method: 'PATCH', body: { isAvailable: false } });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private db details/);
  });
});

test('Admin product details include category and serialize all IDs as strings', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.id, '9007199254740993');
    assert.equal(response.json.data.category_id, '3');
    assert.deepEqual(response.json.data.category, { id: '3', name: 'Dairy', image_url: null, is_active: true });
    assert.equal((await request(base, '/api/admin/products/999', { role: 'ADMIN' })).status, 404);
    assert.equal((await request(base, '/api/admin/products/nope', { role: 'ADMIN' })).status, 400);
  });
});

test('Admin can partially update supported product fields', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993', {
      role: 'ADMIN', method: 'PATCH', body: { name: 'Updated Milk', price: '44.25' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.name, 'Updated Milk');
    assert.equal(response.json.data.price, 44.25);
    assert.equal(response.json.data.stock_quantity, 7);
  });
});

test('Admin product patch rejects empty, unknown and invalid price/stock/category fields', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const body of [{}, { id: '4' }, { createdAt: '2026-01-01' }, { price: 0 }, { price: '1.999' }, { stockQuantity: -1 }]) {
      assert.equal((await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN', method: 'PATCH', body })).status, 400);
    }
    assert.equal((await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN', method: 'PATCH', body: { categoryId: '99' } })).status, 404);
  });
  const inactive = setup({ category: { id: 3n, isActive: false } });
  await withServer(inactive.app, async (base) => {
    assert.equal((await request(base, '/api/admin/products/9007199254740993', { role: 'ADMIN', method: 'PATCH', body: { categoryId: '3' } })).status, 400);
  });
});

test('Admin can deactivate and reactivate without changing stock', async () => {
  const { app, calls, state } = setup();
  await withServer(app, async (base) => {
    const deactivated = await request(base, '/api/admin/products/9007199254740993/availability', { role: 'ADMIN', method: 'PATCH', body: { isAvailable: false } });
    assert.equal(deactivated.status, 200);
    assert.equal(deactivated.json.data.is_available, false);
    assert.equal(state.products[0].stockQuantity, 7);
    const reactivated = await request(base, '/api/admin/products/9007199254740993/availability', { role: 'ADMIN', method: 'PATCH', body: { isAvailable: true } });
    assert.equal(reactivated.status, 200);
    assert.equal(reactivated.json.data.is_available, true);
    assert.equal(state.products[0].stockQuantity, 7);
    assert.deepEqual(calls.update.map((call) => call.data), [{ isAvailable: false }, { isAvailable: true }]);
    assert.equal((await request(base, '/api/admin/products/999/availability', { role: 'ADMIN', method: 'PATCH', body: { isAvailable: false } })).status, 404);
    assert.equal((await request(base, '/api/admin/products/9007199254740993/availability', { role: 'ADMIN', method: 'PATCH', body: { isAvailable: false, stockQuantity: 0 } })).status, 400);
  });
});

test('All product detail, edit and availability routes require an Admin JWT', async () => {
  const { app } = setup();
  const cases = [
    ['/api/admin/products/9007199254740993', 'GET'],
    ['/api/admin/products/9007199254740993', 'PATCH'],
    ['/api/admin/products/9007199254740993/availability', 'PATCH'],
  ];
  await withServer(app, async (base) => {
    for (const [path, method] of cases) {
      assert.equal((await request(base, path, { method })).status, 401);
      assert.equal((await request(base, path, { method, role: 'CUSTOMER' })).status, 403);
      assert.equal((await request(base, path, { method, role: 'DELIVERY_PARTNER' })).status, 403);
      assert.notEqual((await request(base, path, { method, role: 'ADMIN', body: method === 'PATCH' ? { name: 'ok' } : undefined })).status, 403);
    }
  });
});

test('Stock patch uses compare-and-set and rejects a concurrent checkout stock change', async () => {
  const { app, state, calls } = setup({ conflictStockUpdate: true });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/products/9007199254740993', {
      role: 'ADMIN', method: 'PATCH', body: { stockQuantity: 20 },
    });
    assert.equal(response.status, 409);
    assert.equal(state.products[0].stockQuantity, 6);
    assert.equal(calls.updateMany[0].where.stockQuantity, 7);
    assert.equal(state.products[0].stockQuantity, 6, 'the administrator patch did not overwrite the concurrent reservation');
  });
});
