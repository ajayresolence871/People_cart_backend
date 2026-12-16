import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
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
const joinCodeChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
process.env.JWT_SECRET = testJwtSecret;

const [{ default: prisma }, { createHouseholdRouter }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/household/household.routes.js'),
]);

function token(userId) {
  return jwt.sign({ role: 'CUSTOMER' }, testJwtSecret, {
    algorithm: 'HS256', subject: userId, expiresIn: '5m',
  });
}

async function createFixture() {
  const fixture = { userIds: [], productIds: [], householdIds: [] };
  try {
    const createCustomer = async (fullName) => {
      const user = await prisma.user.create({
        data: {
          fullName,
          email: `${randomUUID()}@household.integration.test`,
          passwordHash: 'integration-test-only',
          role: 'CUSTOMER',
        },
      });
      fixture.userIds.push(user.id);
      return user;
    };
    const owner = await createCustomer('Household Integration Owner');
    const member = await createCustomer('Household Integration Member');
    const outsider = await createCustomer('Household Integration Outsider');
    const product = await prisma.product.create({
      data: {
        name: `Household Integration Product ${randomUUID()}`,
        price: '15.25', stockQuantity: 5, isAvailable: true,
      },
    });
    fixture.productIds.push(product.id);
    return { fixture, owner, member, outsider, product };
  } catch (error) {
    await cleanupFixture(fixture);
    throw error;
  }
}

async function cleanupFixture(fixture) {
  if (fixture.householdIds.length) {
    await prisma.sharedBasketItem.deleteMany({ where: { householdId: { in: fixture.householdIds } } });
    await prisma.householdMember.deleteMany({ where: { householdId: { in: fixture.householdIds } } });
    await prisma.household.deleteMany({ where: { id: { in: fixture.householdIds } } });
  }
  if (fixture.productIds.length) {
    await prisma.product.deleteMany({ where: { id: { in: fixture.productIds } } });
  }
  if (fixture.userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: fixture.userIds } } });
  }
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/households', createHouseholdRouter(database));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/households`;
  try {
    await callback(url);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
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

function failBasketWrite(database) {
  return new Proxy(database, {
    get(target, property) {
      if (property === '$transaction') {
        return (callback, ...args) => target.$transaction((transaction) => {
          const itemModel = new Proxy(transaction.sharedBasketItem, {
            get(itemTarget, itemProperty) {
              if (itemProperty === 'upsert') return async () => { throw new Error('Injected basket write failure.'); };
              const value = Reflect.get(itemTarget, itemProperty, itemTarget);
              return typeof value === 'function' ? value.bind(itemTarget) : value;
            },
          });
          const proxy = new Proxy(transaction, {
            get(transactionTarget, transactionProperty) {
              if (transactionProperty === 'sharedBasketItem') return itemModel;
              const value = Reflect.get(transactionTarget, transactionProperty, transactionTarget);
              return typeof value === 'function' ? value.bind(transactionTarget) : value;
            },
          });
          return callback(proxy);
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

test('PostgreSQL persists household owner, join-code member, and shared basket changes', async () => {
  const { fixture, owner, member, outsider, product } = await createFixture();
  try {
    await withApi(prisma, async (url) => {
      const createdResponse = await request(url, owner.id, { method: 'POST', body: { name: 'Integration Household' } });
      assert.equal(createdResponse.status, 201);
      const household = (await createdResponse.json()).data;
      fixture.householdIds.push(BigInt(household.id));
      assert.equal(household.members[0].userId, owner.id);
      assert.equal(household.members[0].memberRole, 'owner');
      assert.equal(typeof household.id, 'string');

      const joined = await request(`${url}/join`, member.id, {
        method: 'POST', body: { joinCode: household.joinCode },
      });
      assert.equal(joined.status, 200);
      assert.equal((await joined.json()).data.members.length, 2);

      const unauthorized = await request(`${url}/${household.id}/items`, outsider.id);
      assert.equal(unauthorized.status, 404);

      const first = await request(`${url}/${household.id}/items`, owner.id, {
        method: 'POST', body: { productId: product.id.toString(), quantity: 2 },
      });
      const firstItem = (await first.json()).data;
      assert.equal(first.status, 200);
      assert.equal(firstItem.productId, product.id.toString());
      const second = await request(`${url}/${household.id}/items`, member.id, {
        method: 'POST', body: { productId: product.id.toString(), quantity: 1 },
      });
      assert.equal((await second.json()).data.quantity, 3);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: BigInt(household.id) } }), 1);

      const update = await request(`${url}/${household.id}/items/${firstItem.id}`, owner.id, {
        method: 'PATCH', body: { quantity: 4 },
      });
      assert.equal((await update.json()).data.quantity, 4);
      const remove = await request(`${url}/${household.id}/items/${firstItem.id}`, member.id, { method: 'DELETE' });
      assert.equal(remove.status, 200);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: BigInt(household.id) } }), 0);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('PostgreSQL rolls back shared basket transaction on item-write failure', async () => {
  const { fixture, owner, product } = await createFixture();
  try {
    const household = await prisma.$transaction(async (transaction) => {
      const created = await transaction.household.create({
        data: {
          name: 'Rollback Household',
          joinCode: `PC-${Array.from({ length: 4 }, () => joinCodeChars[randomInt(joinCodeChars.length)]).join('')}`,
          createdBy: owner.id,
        },
      });
      fixture.householdIds.push(created.id);
      await transaction.householdMember.create({
        data: { householdId: created.id, userId: owner.id, memberRole: 'owner' },
      });
      return created;
    });
    await withApi(failBasketWrite(prisma), async (url) => {
      const response = await request(`${url}/${household.id}/items`, owner.id, {
        method: 'POST', body: { productId: product.id.toString(), quantity: 1 },
      });
      assert.equal(response.status, 500);
      assert.equal(await prisma.sharedBasketItem.count({ where: { householdId: household.id } }), 0);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});
