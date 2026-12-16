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

const [{ default: prisma }, { createOrderRouter }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/order/order.routes.js'),
]);

async function createCustomer(fixture, name) {
  const user = await prisma.user.create({
    data: {
      fullName: name,
      email: `${randomUUID()}@group-order.integration.test`,
      passwordHash: 'integration-test-only',
      role: 'CUSTOMER',
    },
  });
  fixture.userIds.push(user.id);
  return user;
}

async function createFixture({ stockQuantity = 5, basketQuantity = 2 } = {}) {
  const fixture = { userIds: [], householdId: null, productId: null, categoryId: null };
  try {
    const purchaser = await createCustomer(fixture, 'Group Order Purchaser');
    const member = await createCustomer(fixture, 'Group Order Member');
    const household = await prisma.household.create({
      data: {
        name: `Integration Household ${randomUUID()}`,
        joinCode: `T-${randomUUID()}`,
        createdBy: purchaser.id,
        members: {
          create: [
            { userId: purchaser.id, memberRole: 'owner' },
            { userId: member.id, memberRole: 'member' },
          ],
        },
      },
    });
    fixture.householdId = household.id;
    const address = await prisma.customerAddress.create({
      data: {
        userId: purchaser.id,
        id: randomUUID(),
        tag: 'Home',
        houseNo: '10 Integration Road',
        area: 'Test District',
        recipientName: 'Group Order Purchaser',
        phoneNumber: '+91 98765 43210',
      },
    });
    const category = await prisma.category.create({
      data: { name: `Group Order ${randomUUID()}`, isActive: true },
    });
    fixture.categoryId = category.id;
    const product = await prisma.product.create({
      data: {
        name: `Group Product ${randomUUID()}`,
        price: '20.25',
        categoryId: category.id,
        stockQuantity,
        isAvailable: true,
      },
    });
    fixture.productId = product.id;
    const basketItem = await prisma.sharedBasketItem.create({
      data: {
        householdId: household.id,
        productId: product.id,
        quantity: basketQuantity,
        addedBy: member.id,
      },
    });
    return { fixture, purchaser, member, household, address, product, basketItem };
  } catch (error) {
    await cleanup(fixture);
    throw error;
  }
}

async function cleanup(fixture) {
  const conditions = [];
  if (fixture.householdId !== null) conditions.push({ householdId: fixture.householdId });
  if (fixture.userIds.length) conditions.push({ userId: { in: fixture.userIds } });
  if (conditions.length) {
    await prisma.order.deleteMany({ where: { OR: conditions } });
  }
  if (fixture.householdId !== null) {
    await prisma.household.deleteMany({ where: { id: fixture.householdId } });
  }
  if (fixture.productId !== null) {
    await prisma.sharedBasketItem.deleteMany({ where: { productId: fixture.productId } });
  }
  if (fixture.userIds.length) {
    await prisma.customerAddress.deleteMany({ where: { userId: { in: fixture.userIds } } });
  }
  if (fixture.productId !== null) {
    await prisma.product.deleteMany({ where: { id: fixture.productId } });
  }
  if (fixture.categoryId !== null) {
    await prisma.category.deleteMany({ where: { id: fixture.categoryId } });
  }
  if (fixture.userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: fixture.userIds } } });
  }
}

async function withApi(callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/orders', createOrderRouter(prisma));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}/api/orders`);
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
      algorithm: 'HS256', subject: userId, expiresIn: '5m',
    })}`,
    connection: 'close',
  };
}

before(async () => prisma.$connect());
after(async () => {
  await prisma.$disconnect();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

test('PostgreSQL group checkout persists a group order, reserves stock, clears the basket, and shares tracking', async () => {
  const data = await createFixture();
  try {
    await withApi(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/household-checkout`, {
        method: 'POST',
        headers: { ...headers(data.purchaser.id), 'content-type': 'application/json' },
        body: JSON.stringify({
          addressId: data.address.id,
          householdId: data.household.id.toString(),
        }),
      });
      assert.equal(response.status, 201);
      const result = (await response.json()).data;
      assert.equal(result.isGroupOrder, true);
      assert.equal(result.householdName, data.household.name);
      assert.equal(result.totalAmount, '70.50');

      const savedOrder = await prisma.order.findUnique({
        where: { id: BigInt(result.orderId) },
        include: { items: true },
      });
      assert.equal(savedOrder.userId, data.purchaser.id);
      assert.equal(savedOrder.householdId, data.household.id);
      assert.equal(savedOrder.householdName, data.household.name);
      assert.equal(savedOrder.items[0].quantity, 2);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 3);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: data.household.id } }), 0);

      const history = await fetch(`${baseUrl}/`, { headers: headers(data.member.id) });
      const memberOrder = (await history.json()).data[0];
      assert.equal(memberOrder.orderId, result.orderId);
      assert.equal(memberOrder.householdName, data.household.name);
      assert.equal(memberOrder.isPurchaser, false);

      const tracking = await fetch(`${baseUrl}/${result.orderId}/tracking`, {
        headers: headers(data.member.id),
      });
      assert.equal(tracking.status, 200);
      assert.equal((await tracking.json()).data.householdName, data.household.name);
    });
  } finally {
    await cleanup(data.fixture);
  }
});

test('PostgreSQL group checkout rolls back stock and preserves the shared basket when stock is insufficient', async () => {
  const data = await createFixture({ stockQuantity: 1, basketQuantity: 2 });
  try {
    await withApi(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/household-checkout`, {
        method: 'POST',
        headers: { ...headers(data.purchaser.id), 'content-type': 'application/json' },
        body: JSON.stringify({
          addressId: data.address.id,
          householdId: data.household.id.toString(),
        }),
      });
      assert.equal(response.status, 409);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: data.household.id } }), 1);
      assert.equal((await prisma.product.findUnique({ where: { id: data.product.id } })).stockQuantity, 1);
      assert.equal(await prisma.order.count({ where: { householdId: data.household.id } }), 0);
    });
  } finally {
    await cleanup(data.fixture);
  }
});
