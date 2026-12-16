import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import jwt from 'jsonwebtoken';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalSecret = process.env.JWT_SECRET;
const secret = randomUUID();
process.env.JWT_SECRET = secret;

const [{ default: prisma }, { createAdminRouter }, { createTestAuthentication }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/admin/admin.routes.js'),
  import('../test-support/auth.js'),
]);

const authentication = createTestAuthentication(secret);

after(async () => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
  await prisma.$disconnect();
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture({ stock = 10 } = {}) {
  const admin = await prisma.user.create({
    data: {
      fullName: 'Inventory Integration Admin',
      email: `${randomUUID()}@inventory.integration.test`,
      passwordHash: 'integration-only',
      role: 'ADMIN',
    },
  });
  const product = await prisma.product.create({
    data: {
      name: `Inventory Integration Product ${randomUUID()}`,
      price: '3.50',
      stockQuantity: stock,
      isAvailable: true,
    },
  });
  const token = authentication.issueToken(admin.id, 'ADMIN');
  return { admin, product, token };
}

async function cleanup(data) {
  await prisma.inventoryAdjustment.deleteMany({ where: { productId: data.product.id } });
  await prisma.product.deleteMany({ where: { id: data.product.id } });
  await prisma.user.deleteMany({ where: { id: data.admin.id } });
}

async function withServer(database, token, callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(database, { authenticate: authentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`, token); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, token, path, { method = 'GET', body } = {}) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

async function withFixture(options, callback) {
  const data = await fixture(options);
  try { await callback(data); }
  finally { await cleanup(data); }
}

test('PostgreSQL inventory increases/decreases stock and records admin attribution and paginated history', async () => {
  await withFixture({ stock: 5 }, async ({ admin, product, token }) => {
    await withServer(prisma, token, async (base) => {
      const increase = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, {
        method: 'POST', body: { type: 'INCREASE', quantity: 2, reason: 'Delivery received' },
      });
      assert.equal(increase.status, 201);
      assert.equal(increase.json.data.stock_quantity, 7);
      assert.equal(increase.json.data.adjustment.admin_id, admin.id);
      assert.equal(increase.json.data.adjustment.previous_stock_quantity, 5);
      assert.equal(increase.json.data.adjustment.new_stock_quantity, 7);
      assert.equal(increase.json.data.adjustment.quantity_difference, 2);

      const decrease = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, {
        method: 'POST', body: { type: 'DECREASE', quantity: 3, reason: 'Damaged items' },
      });
      assert.equal(decrease.status, 201);
      assert.equal(decrease.json.data.stock_quantity, 4);

      const increaseAgain = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, {
        method: 'POST', body: { type: 'INCREASE', quantity: 1, reason: 'Cycle count correction' },
      });
      assert.equal(increaseAgain.status, 201);

      const page1 = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments?limit=2&page=1`);
      const page2 = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments?limit=2&page=2`);
      assert.equal(page1.json.pagination.total, 3);
      assert.equal(page1.json.data.length, 2);
      assert.equal(page2.json.data.length, 1);
      assert.equal(page1.json.data[0].quantity_difference, 1);
      assert.equal(page1.json.data[1].quantity_difference, -3);
      assert.equal(page1.json.data[0].admin.name, 'Inventory Integration Admin');
      assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).stockQuantity, 5);
    });
  });
});

test('PostgreSQL rejects invalid adjustments and insufficient stock without audit rows', async () => {
  await withFixture({ stock: 2 }, async ({ product, token }) => {
    await withServer(prisma, token, async (base) => {
      for (const body of [
        { type: 'DECREASE', quantity: 3, reason: 'Too much' },
        { type: 'INCREASE', quantity: 0, reason: 'Zero' },
        { type: 'INCREASE', quantity: -1, reason: 'Negative' },
        { type: 'INVALID', quantity: 1, reason: 'Bad type' },
        { type: 'INCREASE', quantity: 1, reason: '  ' },
        { type: 'INCREASE', quantity: 1 },
      ]) {
        const response = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, { method: 'POST', body });
        assert.ok([400, 409].includes(response.status));
      }
      assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).stockQuantity, 2);
      assert.equal(await prisma.inventoryAdjustment.count({ where: { productId: product.id } }), 0);
      assert.equal((await request(base, token, '/api/admin/products/9223372036854775807/inventory-adjustments', { method: 'POST', body: { type: 'INCREASE', quantity: 1, reason: 'Absent' } })).status, 404);
    });
  });
});

test('PostgreSQL rolls back stock update when audit insertion fails', async () => {
  await withFixture({ stock: 9 }, async ({ product, token }) => {
    const failingDatabase = {
      product: prisma.product,
      inventoryAdjustment: prisma.inventoryAdjustment,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        product: tx.product,
        inventoryAdjustment: {
          create: async () => { throw new Error('injected audit insert failure'); },
        },
      })),
    };
    await withServer(failingDatabase, token, async (base) => {
      const response = await request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, {
        method: 'POST', body: { type: 'INCREASE', quantity: 4, reason: 'Must roll back' },
      });
      assert.equal(response.status, 500);
      assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).stockQuantity, 9);
      assert.equal(await prisma.inventoryAdjustment.count({ where: { productId: product.id } }), 0);
    });
  });
});

test('PostgreSQL checkout reservation racing an Admin adjustment returns conflict without overwriting stock', async () => {
  await withFixture({ stock: 10 }, async ({ product, token }) => {
    const reservationHasLock = deferred();
    const finishReservation = deferred();
    const adminReachedCas = deferred();
    const continueAdminCas = deferred();
    const databaseWithBarrier = {
      product: prisma.product,
      inventoryAdjustment: prisma.inventoryAdjustment,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        product: {
          findUnique: (args) => tx.product.findUnique(args),
          updateMany: async (args) => {
            adminReachedCas.resolve();
            await continueAdminCas.promise;
            return tx.product.updateMany(args);
          },
        },
        inventoryAdjustment: tx.inventoryAdjustment,
      })),
    };

    await withServer(databaseWithBarrier, token, async (base) => {
      const checkoutReservation = prisma.$transaction(async (tx) => {
        const result = await tx.product.updateMany({
          where: { id: product.id, isAvailable: true, stockQuantity: { gte: 3 } },
          data: { stockQuantity: { decrement: 3 } },
        });
        assert.equal(result.count, 1);
        reservationHasLock.resolve();
        await finishReservation.promise;
      });
      await reservationHasLock.promise;

      const adminResponsePromise = request(base, token, `/api/admin/products/${product.id}/inventory-adjustments`, {
        method: 'POST', body: { type: 'INCREASE', quantity: 5, reason: 'Received during checkout' },
      });
      await adminReachedCas.promise;
      finishReservation.resolve();
      await checkoutReservation;
      continueAdminCas.resolve();
      const response = await adminResponsePromise;
      assert.equal(response.status, 409);
      assert.equal((await prisma.product.findUnique({ where: { id: product.id } })).stockQuantity, 7);
      assert.equal(await prisma.inventoryAdjustment.count({ where: { productId: product.id } }), 0);
    });
  });
});

test('Two concurrent PostgreSQL Admin adjustments cannot overwrite each other', async () => {
  await withFixture({ stock: 10 }, async ({ product, token }) => {
    const bothAtCas = deferred();
    let casWaiters = 0;
    const databaseWithBarrier = {
      product: prisma.product,
      inventoryAdjustment: prisma.inventoryAdjustment,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        product: {
          findUnique: (args) => tx.product.findUnique(args),
          updateMany: async (args) => {
            casWaiters += 1;
            if (casWaiters === 2) bothAtCas.resolve();
            await bothAtCas.promise;
            return tx.product.updateMany(args);
          },
        },
        inventoryAdjustment: tx.inventoryAdjustment,
      })),
    };

    await withServer(databaseWithBarrier, token, async (base) => {
      const url = `/api/admin/products/${product.id}/inventory-adjustments`;
      const [first, second] = await Promise.all([
        request(base, token, url, { method: 'POST', body: { type: 'INCREASE', quantity: 2, reason: 'Concurrent one' } }),
        request(base, token, url, { method: 'POST', body: { type: 'INCREASE', quantity: 3, reason: 'Concurrent two' } }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [201, 409]);
      const finalStock = (await prisma.product.findUnique({ where: { id: product.id } })).stockQuantity;
      assert.ok([12, 13].includes(finalStock));
      assert.equal(await prisma.inventoryAdjustment.count({ where: { productId: product.id } }), 1);
    });
  });
});
