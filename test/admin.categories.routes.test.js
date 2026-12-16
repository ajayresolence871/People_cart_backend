import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-categories-test-secret';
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

function category(id, name, isActive = true, imageUrl = null) {
  return { id: BigInt(id), name, imageUrl, createdAt: new Date('2026-11-17T10:00:00.000Z'), isActive };
}

function setup({ initial = [category(1, 'Dairy'), category(2, 'Archived', false)], fail = null, duplicateUpdate = false } = {}) {
  const state = { categories: initial.map((row) => ({ ...row })) };
  const calls = { count: [], findMany: [], create: [], get: [], update: [] };
  const db = {
    category: {
      async count({ where }) {
        calls.count.push({ where });
        if (fail === 'count') throw new Error('private database detail');
        return state.categories.filter((row) => !where.name || row.name.toLowerCase().includes(where.name.contains.toLowerCase())).length;
      },
      async findMany(args) {
        calls.findMany.push(args);
        if (fail === 'findMany') throw new Error('private database detail');
        const filtered = state.categories.filter((row) => !args.where.name || row.name.toLowerCase().includes(args.where.name.contains.toLowerCase()))
          .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
        return filtered.slice(args.skip, args.skip + args.take);
      },
      async findUnique({ where }) {
        calls.get.push(where);
        if (fail === 'get') throw new Error('private database detail');
        return state.categories.find((row) => row.id === where.id) ?? null;
      },
      async create({ data }) {
        calls.create.push(data);
        if (fail === 'create') throw new Error('private database detail');
        if (state.categories.some((row) => row.name === data.name)) throw Object.assign(new Error('Unique'), { code: 'P2002' });
        const created = category(state.categories.reduce((max, row) => row.id > max ? row.id : max, 0n) + 1n, data.name, data.isActive, data.imageUrl ?? null);
        state.categories.push(created);
        return created;
      },
      async update({ where, data }) {
        calls.update.push({ where, data });
        if (fail === 'update') throw new Error('private database detail');
        const current = state.categories.find((row) => row.id === where.id);
        if (!current) throw Object.assign(new Error('Missing'), { code: 'P2025' });
        if (duplicateUpdate || (data.name && state.categories.some((row) => row.id !== where.id && row.name === data.name))) {
          throw Object.assign(new Error('Unique'), { code: 'P2002' });
        }
        Object.assign(current, data);
        return current;
      },
    },
  };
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

test('Admin category listing includes inactive categories with pagination and stable ordering', async () => {
  const { app, calls } = setup({ initial: [category(1, 'Dairy'), category(2, 'Archived', false), category(3, 'Bakery')] });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/categories?page=1&limit=2&q=a', { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data.map((row) => row.name), ['Archived', 'Bakery']);
    assert.equal(response.json.data[0].is_active, false);
    assert.deepEqual(response.json.pagination, { page: 1, limit: 2, total: 3, totalPages: 2 });
    assert.deepEqual(calls.findMany[0].orderBy, [{ name: 'asc' }, { id: 'asc' }]);
    assert.deepEqual(calls.findMany[0].where, { name: { contains: 'a', mode: 'insensitive' } });
  });
});

test('Admin creates categories and the active flag defaults to true', async () => {
  const { app, calls } = setup({ initial: [] });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/categories', { role: 'ADMIN', method: 'POST', body: { name: '  Produce ', imageUrl: 'https://example.test/produce.png' } });
    assert.equal(response.status, 201);
    assert.equal(response.json.data.id, '1');
    assert.equal(response.json.data.name, 'Produce');
    assert.equal(response.json.data.is_active, true);
    assert.deepEqual(calls.create[0], { name: 'Produce', imageUrl: 'https://example.test/produce.png', isActive: true });
  });
});

test('Database unique constraint safely rejects duplicate category creation and update', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const createResponse = await request(base, '/api/admin/categories', { role: 'ADMIN', method: 'POST', body: { name: 'Dairy' } });
    assert.equal(createResponse.status, 409);
    assert.match(createResponse.json.message, /already exists/);
    const updateResponse = await request(base, '/api/admin/categories/2', { role: 'ADMIN', method: 'PATCH', body: { name: 'Dairy' } });
    assert.equal(updateResponse.status, 409);
    const concurrent = setup({ duplicateUpdate: true });
    await withServer(concurrent.app, async (concurrentBase) => {
      const response = await request(concurrentBase, '/api/admin/categories/2', { role: 'ADMIN', method: 'PATCH', body: { name: 'Concurrent duplicate' } });
      assert.equal(response.status, 409);
    });
  });
});

test('Admin category details and partial updates use string IDs', async () => {
  const { app } = setup({ initial: [category('9007199254740993', 'Dairy')] });
  await withServer(app, async (base) => {
    const detail = await request(base, '/api/admin/categories/9007199254740993', { role: 'ADMIN' });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.data.id, '9007199254740993');
    const updated = await request(base, '/api/admin/categories/9007199254740993', { role: 'ADMIN', method: 'PATCH', body: { imageUrl: 'https://example.test/new.png' } });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.data.image_url, 'https://example.test/new.png');
    assert.equal((await request(base, '/api/admin/categories/9', { role: 'ADMIN' })).status, 404);
    assert.equal((await request(base, '/api/admin/categories/nope', { role: 'ADMIN' })).status, 400);
  });
});

test('Category mutations reject empty, unknown and invalid fields', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const body of [{}, { name: '  ' }, { id: '9', name: 'Injected' }, { name: 'X', createdAt: 'today' }, { name: 'X', imageUrl: 'javascript:alert(1)' }]) {
      assert.equal((await request(base, '/api/admin/categories', { role: 'ADMIN', method: 'POST', body })).status, 400);
    }
    for (const body of [{}, { isActive: false }, { name: 'X', isActive: false }, { name: 'X', ignored: 1 }]) {
      assert.equal((await request(base, '/api/admin/categories/1', { role: 'ADMIN', method: 'PATCH', body })).status, 400);
    }
    assert.equal((await request(base, '/api/admin/categories/1/availability', { role: 'ADMIN', method: 'PATCH', body: { isActive: false, name: 'bad' } })).status, 400);
  });
});

test('Availability endpoint activates and deactivates without deleting category relationships', async () => {
  const { app, calls, state } = setup();
  await withServer(app, async (base) => {
    const off = await request(base, '/api/admin/categories/1/availability', { role: 'ADMIN', method: 'PATCH', body: { isActive: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.data.is_active, false);
    const on = await request(base, '/api/admin/categories/1/availability', { role: 'ADMIN', method: 'PATCH', body: { isActive: true } });
    assert.equal(on.status, 200);
    assert.equal(state.categories[0].isActive, true);
    assert.deepEqual(calls.update.map((call) => call.data), [{ isActive: false }, { isActive: true }]);
    assert.equal((await request(base, '/api/admin/categories/99/availability', { role: 'ADMIN', method: 'PATCH', body: { isActive: false } })).status, 404);
  });
});

test('All category endpoints require an Admin JWT', async () => {
  const { app } = setup();
  const requests = [
    ['/api/admin/categories', 'GET'], ['/api/admin/categories', 'POST'],
    ['/api/admin/categories/1', 'GET'], ['/api/admin/categories/1', 'PATCH'],
    ['/api/admin/categories/1/availability', 'PATCH'],
  ];
  await withServer(app, async (base) => {
    for (const [path, method] of requests) {
      assert.equal((await request(base, path, { method })).status, 401);
      assert.equal((await request(base, path, { method, role: 'CUSTOMER', body: method === 'POST' || method === 'PATCH' ? { name: 'test' } : undefined })).status, 403);
      assert.equal((await request(base, path, { method, role: 'DELIVERY_PARTNER', body: method === 'POST' || method === 'PATCH' ? { name: 'test' } : undefined })).status, 403);
    }
  });
});

test('Prisma failures return generic category errors', async () => {
  for (const [failure, path, method, body] of [
    ['count', '/api/admin/categories', 'GET'],
    ['create', '/api/admin/categories', 'POST', { name: 'Fresh' }],
    ['get', '/api/admin/categories/1', 'GET'],
    ['update', '/api/admin/categories/1', 'PATCH', { name: 'Updated' }],
    ['update', '/api/admin/categories/1/availability', 'PATCH', { isActive: false }],
  ]) {
    const { app } = setup({ fail: failure });
    await withServer(app, async (base) => {
      const response = await request(base, path, { role: 'ADMIN', method, body });
      assert.equal(response.status, 500);
      assert.doesNotMatch(JSON.stringify(response.json), /private database detail/);
    });
  }
});
