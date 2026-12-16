import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after, before } from 'node:test';
import jwt from 'jsonwebtoken';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalJwtSecret = process.env.JWT_SECRET;
const testJwtSecret = randomUUID();
process.env.JWT_SECRET = testJwtSecret;

const [{ default: prisma }, { createWishlistRouter }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/wishlist/wishlist.routes.js'),
]);

async function createFixture({ isAvailable = true, stockQuantity = 4 } = {}) {
  const fixture = { userIds: [], productId: null };
  try {
    const users = await Promise.all(
      ['Wishlist Integration A', 'Wishlist Integration B'].map((fullName) =>
        prisma.user.create({
          data: {
            fullName,
            email: `${randomUUID()}@wishlist.integration.test`,
            passwordHash: 'integration-test-only',
            role: 'CUSTOMER',
          },
        }),
      ),
    );
    fixture.userIds.push(...users.map((user) => user.id));
    const product = await prisma.product.create({
      data: {
        name: `Wishlist Product ${randomUUID()}`,
        description: 'Wishlist integration fixture',
        price: '23.45',
        imageUrl: 'https://example.test/wishlist.png',
        stockQuantity,
        isAvailable,
      },
    });
    fixture.productId = product.id;
    return { fixture, users, product };
  } catch (error) {
    await cleanup(fixture);
    throw error;
  }
}

async function cleanup(fixture) {
  if (fixture.userIds.length) {
    await prisma.customerWishlist.deleteMany({
      where: { userId: { in: fixture.userIds } },
    });
  }
  if (fixture.productId !== null) {
    await prisma.product.deleteMany({ where: { id: fixture.productId } });
  }
  if (fixture.userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: fixture.userIds } } });
  }
}

async function withApi(callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/wishlist', createWishlistRouter(prisma));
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

function headers(userId) {
  return {
    authorization: `Bearer ${jwt.sign({ role: 'CUSTOMER' }, testJwtSecret, {
      algorithm: 'HS256',
      subject: userId,
      expiresIn: '5m',
    })}`,
    connection: 'close',
  };
}

async function postProduct(url, userId, productId) {
  return fetch(url, {
    method: 'POST',
    headers: { ...headers(userId), 'content-type': 'application/json' },
    body: JSON.stringify({ productId: productId.toString() }),
  });
}

before(async () => prisma.$connect());
after(async () => {
  await prisma.$disconnect();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

test('PostgreSQL wishlist persists saved products and isolates customers', async () => {
  const data = await createFixture();
  try {
    await withApi(async (url) => {
      const addResponses = await Promise.all([
        postProduct(url, data.users[0].id, data.product.id),
        postProduct(url, data.users[0].id, data.product.id),
      ]);
      assert.deepEqual(addResponses.map((response) => response.status).sort(), [200, 201]);
      const saved = (await addResponses.find((response) => response.status === 201).json()).data;
      assert.equal(saved.productId, data.product.id.toString());
      assert.equal(saved.product.price, 23.45);
      assert.equal(saved.product.image_url, 'https://example.test/wishlist.png');
      assert.equal(await prisma.customerWishlist.count({ where: { userId: data.users[0].id } }), 1);

      const ownerList = await fetch(url, { headers: headers(data.users[0].id) });
      assert.equal((await ownerList.json()).data.length, 1);
      const otherList = await fetch(url, { headers: headers(data.users[1].id) });
      assert.deepEqual((await otherList.json()).data, []);

      const ownerCheck = await fetch(`${url}/check/${data.product.id}`, {
        headers: headers(data.users[0].id),
      });
      assert.equal((await ownerCheck.json()).data.isSaved, true);
      const otherCheck = await fetch(`${url}/check/${data.product.id}`, {
        headers: headers(data.users[1].id),
      });
      assert.equal((await otherCheck.json()).data.isSaved, false);

      const foreignDelete = await fetch(`${url}/${data.product.id}`, {
        method: 'DELETE',
        headers: headers(data.users[1].id),
      });
      assert.equal(foreignDelete.status, 404);
      assert.equal(await prisma.customerWishlist.count({ where: { userId: data.users[0].id } }), 1);

      const remove = await fetch(`${url}/${data.product.id}`, {
        method: 'DELETE',
        headers: headers(data.users[0].id),
      });
      assert.equal(remove.status, 200);
      assert.equal(await prisma.customerWishlist.count({ where: { userId: data.users[0].id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('PostgreSQL wishlist exposes unavailable product status without losing the saved entry', async () => {
  const data = await createFixture({ isAvailable: false, stockQuantity: 0 });
  try {
    await withApi(async (url) => {
      const response = await postProduct(url, data.users[0].id, data.product.id);
      assert.equal(response.status, 201);
      const list = await fetch(url, { headers: headers(data.users[0].id) });
      const entry = (await list.json()).data[0];
      assert.equal(entry.product.is_available, false);
      assert.equal(entry.product.stock_quantity, 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});
