import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import app from '../src/app.js';
import { createWishlistRouter } from '../src/modules/wishlist/wishlist.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const TEST_SECRET = 'wishlist-api-test-secret';
const CUSTOMER_A = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_B = '22222222-2222-4222-8222-222222222222';
const originalJwtSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = TEST_SECRET;
const testAuthentication = createTestAuthentication(TEST_SECRET);

after(() => {
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

function token(userId = CUSTOMER_A, role = 'CUSTOMER') {
  return testAuthentication.issueToken(userId, role);
}

function makeProduct(id, overrides = {}) {
  return {
    id: BigInt(id),
    name: `Product ${id}`,
    description: `Description ${id}`,
    price: 12.5,
    imageUrl: `https://example.test/${id}.png`,
    categoryId: 20n,
    stockQuantity: 7,
    isAvailable: true,
    createdAt: new Date('2026-11-16T10:00:00.000Z'),
    ...overrides,
  };
}

function createDatabase({ products = [makeProduct(1), makeProduct(2)] } = {}) {
  const productRows = new Map(products.map((product) => [product.id.toString(), product]));
  const entries = [];
  const includeProduct = (entry) => ({
    ...entry,
    product: productRows.get(entry.productId.toString()),
  });

  return {
    entries,
    product: {
      async findUnique({ where }) {
        return productRows.get(where.id.toString()) ?? null;
      },
    },
    customerWishlist: {
      async findMany({ where }) {
        return entries
          .filter((entry) => entry.userId === where.userId)
          .sort((left, right) => right.createdAt - left.createdAt)
          .map(includeProduct);
      },
      async findUnique({ where }) {
        const key = where.userId_productId;
        const entry = entries.find(
          (row) => row.userId === key.userId && row.productId === key.productId,
        );
        return entry ? includeProduct(entry) : null;
      },
      async create({ data }) {
        if (entries.some((entry) => entry.userId === data.userId && entry.productId === data.productId)) {
          throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        }
        const entry = { ...data, createdAt: new Date('2026-11-16T10:01:00.000Z') };
        entries.push(entry);
        return includeProduct(entry);
      },
      async deleteMany({ where }) {
        const before = entries.length;
        for (let index = entries.length - 1; index >= 0; index--) {
          if (entries[index].userId === where.userId && entries[index].productId === where.productId) {
            entries.splice(index, 1);
          }
        }
        return { count: before - entries.length };
      },
    },
  };
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/wishlist', createWishlistRouter(database, { authenticate: testAuthentication.authenticate }));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}/api/wishlist`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function request(url, { userToken, method = 'GET', body } = {}) {
  const headers = { connection: 'close' };
  if (userToken) headers.authorization = `Bearer ${userToken}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('all wishlist routes require a CUSTOMER JWT', async () => {
  await withApi(createDatabase(), async (url) => {
    const routes = [
      [url, 'GET'],
      [url, 'POST', { productId: '1' }],
      [`${url}/1`, 'DELETE'],
      [`${url}/check/1`, 'GET'],
    ];
    for (const [path, method, body] of routes) {
      const response = await request(path, { method, body });
      assert.equal(response.status, 401);
    }
    const admin = await request(url, { userToken: token(CUSTOMER_A, 'ADMIN') });
    assert.equal(admin.status, 403);
  });
});

test('application mounts wishlist routes at /api/wishlist', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    const response = await request(`http://127.0.0.1:${port}/api/wishlist`);
    assert.equal(response.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('customer adds a product and duplicate adds return the same saved entry', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    const first = await request(url, {
      userToken: token(), method: 'POST', body: { productId: '1' },
    });
    assert.equal(first.status, 201);
    const firstData = (await first.json()).data;
    assert.equal(firstData.productId, '1');
    assert.equal(firstData.product.id, '1');
    assert.equal(firstData.product.price, 12.5);
    assert.equal(firstData.product.image_url, 'https://example.test/1.png');
    assert.equal(firstData.product.stock_quantity, 7);
    assert.equal(firstData.product.is_available, true);

    const duplicate = await request(url, {
      userToken: token(), method: 'POST', body: { productId: '1' },
    });
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).data.productId, '1');
    assert.equal(database.entries.length, 1);
  });
});

test('wishlist listing is customer-scoped and includes product-card fields', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    await request(url, { userToken: token(), method: 'POST', body: { productId: '1' } });
    await request(url, { userToken: token(CUSTOMER_B), method: 'POST', body: { productId: '2' } });

    const response = await request(url, { userToken: token() });
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    assert.equal(data.length, 1);
    assert.equal(data[0].productId, '1');
    assert.equal(data[0].product.name, 'Product 1');
    assert.equal(database.entries.length, 2);
  });
});

test('customer removes only their saved product and missing entries return 404', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    await request(url, { userToken: token(), method: 'POST', body: { productId: '1' } });
    await request(url, { userToken: token(CUSTOMER_B), method: 'POST', body: { productId: '2' } });

    const notOwned = await request(`${url}/1`, { userToken: token(CUSTOMER_B), method: 'DELETE' });
    assert.equal(notOwned.status, 404);
    assert.deepEqual(database.entries.map((entry) => entry.userId), [CUSTOMER_A, CUSTOMER_B]);
    const removed = await request(`${url}/1`, { userToken: token(CUSTOMER_A), method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.deepEqual(database.entries.map((entry) => entry.userId), [CUSTOMER_B]);
    const missing = await request(`${url}/1`, { userToken: token(CUSTOMER_A), method: 'DELETE' });
    assert.equal(missing.status, 404);
    assert.equal(database.entries.length, 1);
  });
});

test('wishlist check reports saved state and rejects invalid or nonexistent products', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    await request(url, { userToken: token(), method: 'POST', body: { productId: '1' } });

    const saved = await request(`${url}/check/1`, { userToken: token() });
    assert.deepEqual((await saved.json()).data, { productId: '1', isSaved: true });
    const notSaved = await request(`${url}/check/2`, { userToken: token() });
    assert.deepEqual((await notSaved.json()).data, { productId: '2', isSaved: false });
    assert.equal((await request(`${url}/check/0`, { userToken: token() })).status, 400);
    assert.equal((await request(`${url}/check/999`, { userToken: token() })).status, 404);
  });
});

test('invalid add bodies and missing products are rejected', async () => {
  await withApi(createDatabase(), async (url) => {
    for (const body of [
      {},
      { productId: 'not-an-id' },
      { productId: '9223372036854775808' },
      { productId: '1', userId: CUSTOMER_B },
    ]) {
      const response = await request(url, {
        userToken: token(), method: 'POST', body,
      });
      assert.equal(response.status, 400);
    }
    const missingProduct = await request(url, {
      userToken: token(), method: 'POST', body: { productId: '999' },
    });
    assert.equal(missingProduct.status, 404);
  });
});

test('two customers maintain independent wishlists for the same product', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    await request(url, { userToken: token(), method: 'POST', body: { productId: '1' } });
    const customerBCheck = await request(`${url}/check/1`, { userToken: token(CUSTOMER_B) });
    assert.deepEqual((await customerBCheck.json()).data, { productId: '1', isSaved: false });
    await request(url, { userToken: token(CUSTOMER_B), method: 'POST', body: { productId: '1' } });
    assert.equal(database.entries.length, 2);
  });
});
