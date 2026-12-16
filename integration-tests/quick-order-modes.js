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

const [{ default: prisma }, { createQuickOrderModeRouter }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/quick-order-mode/quick-order-mode.routes.js'),
]);

async function createCustomer(fixture) {
  const customer = await prisma.user.create({
    data: {
      fullName: 'Quick Mode Integration Customer',
      email: `${randomUUID()}@quick-mode.integration.test`,
      passwordHash: 'integration-test-only',
      role: 'CUSTOMER',
    },
  });
  fixture.userIds.push(customer.id);
  return customer;
}

async function createFixture() {
  const fixture = { userIds: [], productIds: [], modeIds: [] };
  try {
    const customer = await createCustomer(fixture);
    const product = await prisma.product.create({
      data: {
        name: `Quick Mode Integration Product ${randomUUID()}`,
        price: '15.25',
        stockQuantity: 5,
        isAvailable: true,
      },
    });
    fixture.productIds.push(product.id);
    const nextProduct = await prisma.product.create({
      data: {
        name: `Quick Mode Integration Product ${randomUUID()}`,
        price: '7.50',
        stockQuantity: 5,
        isAvailable: true,
      },
    });
    fixture.productIds.push(nextProduct.id);
    return { ...fixture, customer, product, nextProduct };
  } catch (error) {
    await cleanupFixture(fixture);
    throw error;
  }
}

async function cleanupFixture(fixture) {
  if (fixture.modeIds.length > 0) {
    await prisma.quickOrderMode.deleteMany({ where: { id: { in: fixture.modeIds } } });
  }
  if (fixture.userIds.length > 0) {
    await prisma.quickOrderMode.deleteMany({ where: { userId: { in: fixture.userIds } } });
  }
  if (fixture.productIds.length > 0) {
    await prisma.product.deleteMany({ where: { id: { in: fixture.productIds } } });
  }
  if (fixture.userIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: fixture.userIds } } });
  }
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/quick-order-modes', createQuickOrderModeRouter(database));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}/api/quick-order-modes`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function token(userId) {
  return jwt.sign({ role: 'CUSTOMER' }, testJwtSecret, {
    algorithm: 'HS256',
    subject: userId,
    expiresIn: '5m',
  });
}

async function request(url, userId, { method = 'GET', body } = {}) {
  return fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token(userId)}`,
      'content-type': 'application/json',
      connection: 'close',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function failItemInsert(database) {
  return new Proxy(database, {
    get(target, property) {
      if (property === '$transaction') {
        return (callback, ...args) => target.$transaction((transaction) => {
          const itemModel = new Proxy(transaction.quickOrderModeItem, {
            get(itemTarget, itemProperty) {
              if (itemProperty === 'createMany') {
                return async () => { throw new Error('Injected item insert failure.'); };
              }
              const value = Reflect.get(itemTarget, itemProperty, itemTarget);
              return typeof value === 'function' ? value.bind(itemTarget) : value;
            },
          });
          const transactionProxy = new Proxy(transaction, {
            get(transactionTarget, transactionProperty) {
              if (transactionProperty === 'quickOrderModeItem') return itemModel;
              const value = Reflect.get(transactionTarget, transactionProperty, transactionTarget);
              return typeof value === 'function' ? value.bind(transactionTarget) : value;
            },
          });
          return callback(transactionProxy);
        }, ...args);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

before(async () => { await prisma.$connect(); });

after(async () => {
  await prisma.$disconnect();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

test('PostgreSQL persists, updates, isolates and deletes customer quick modes', async () => {
  const fixture = await createFixture();
  try {
    await withApi(prisma, async (url) => {
      const created = await request(url, fixture.customer.id, {
        method: 'POST',
        body: {
          name: 'Weekly groceries',
          items: [
            { productId: fixture.product.id.toString(), quantity: 2 },
            { productId: fixture.product.id.toString(), quantity: 1 },
          ],
        },
      });
      assert.equal(created.status, 201);
      const createdData = (await created.json()).data;
      fixture.modeIds.push(createdData.id);
      assert.equal(createdData.items.length, 1);
      assert.equal(createdData.items[0].quantity, 3);
      assert.equal(createdData.items[0].product.id, fixture.product.id.toString());

      const stored = await prisma.quickOrderMode.findUnique({
        where: { id: createdData.id },
        include: { items: true },
      });
      assert.equal(stored.userId, fixture.customer.id);
      assert.equal(stored.items.length, 1);
      assert.equal(stored.items[0].quantity, 3);

      const otherCustomer = await createCustomer(fixture);
      assert.equal((await request(`${url}/${createdData.id}`, otherCustomer.id)).status, 404);

      const update = await request(`${url}/${createdData.id}`, fixture.customer.id, {
        method: 'PUT',
        body: {
          name: 'Updated groceries',
          tagline: 'Revised list',
          items: [{ productId: fixture.nextProduct.id.toString(), quantity: 4 }],
        },
      });
      assert.equal(update.status, 200);
      const updated = (await update.json()).data;
      assert.equal(updated.name, 'Updated groceries');
      assert.equal(updated.items.length, 1);
      assert.equal(updated.items[0].productId, fixture.nextProduct.id.toString());

      const listed = await request(url, fixture.customer.id);
      assert.equal((await listed.json()).data.length, 1);
      const deleted = await request(`${url}/${createdData.id}`, fixture.customer.id, { method: 'DELETE' });
      assert.equal(deleted.status, 200);
      assert.equal(await prisma.quickOrderMode.count({ where: { id: createdData.id } }), 0);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('PostgreSQL rolls back a quick mode if its items fail to insert', async () => {
  const fixture = await createFixture();
  try {
    await withApi(failItemInsert(prisma), async (url) => {
      const response = await request(url, fixture.customer.id, {
        method: 'POST',
        body: {
          name: 'Rollback check',
          items: [{ productId: fixture.product.id.toString(), quantity: 1 }],
        },
      });
      assert.equal(response.status, 500);
      assert.equal(
        await prisma.quickOrderMode.count({ where: { userId: fixture.customer.id } }),
        0,
      );
    });
  } finally {
    await cleanupFixture(fixture);
  }
});
