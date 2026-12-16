import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import { createHouseholdRouter } from '../src/modules/household/household.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'household-api-test-secret';
const CUSTOMER_A = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_B = '22222222-2222-4222-8222-222222222222';
const originalSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const testAuthentication = createTestAuthentication(SECRET);

after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

function token(userId = CUSTOMER_A, role = 'CUSTOMER') {
  return testAuthentication.issueToken(userId, role);
}

function makeDatabase({ failBasketUpsert = false } = {}) {
  const state = {
    households: [],
    memberships: [],
    items: [],
    nextHouseholdId: 1n,
    nextItemId: 1n,
    failBasketUpsert,
    users: new Map([
      [CUSTOMER_A, { id: CUSTOMER_A, fullName: 'Customer A' }],
      [CUSTOMER_B, { id: CUSTOMER_B, fullName: 'Customer B' }],
    ]),
    products: new Map([
      ['10', {
        id: 10n,
        name: 'Milk',
        price: new Prisma.Decimal('35.50'),
        imageUrl: null,
        stockQuantity: 5,
        maxPurchaseQuantity: 4,
        isAvailable: true,
        categoryId: null,
        category: null,
      }],
      ['11', {
        id: 11n,
        name: 'Unavailable',
        price: new Prisma.Decimal('12.00'),
        imageUrl: null,
        stockQuantity: 9,
        isAvailable: false,
        categoryId: null,
        category: null,
      }],
    ]),
  };

  const clone = (source) => ({
    ...source,
    households: source.households.map((row) => ({ ...row })),
    memberships: source.memberships.map((row) => ({ ...row })),
    items: source.items.map((row) => ({ ...row })),
    users: new Map(source.users),
    products: new Map(source.products),
  });

  function createClient(draft) {
    const household = {
      async create({ data }) {
        if (draft.households.some((row) => row.joinCode === data.joinCode)) {
          throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        }
        const row = { id: draft.nextHouseholdId++, ...data, createdAt: new Date('2026-11-13T10:00:00Z') };
        draft.households.push(row);
        return row;
      },
      async findUnique({ where, include }) {
        const row = where.id !== undefined
          ? draft.households.find((item) => item.id === where.id)
          : draft.households.find((item) => item.joinCode === where.joinCode);
        if (!row) return null;
        if (!include?.members) return { ...row };
        return {
          ...row,
          members: draft.memberships
            .filter((member) => member.householdId === row.id)
            .sort((a, b) => a.joinedAt - b.joinedAt)
            .map((member) => ({ ...member, user: draft.users.get(member.userId) })),
        };
      },
    };
    const householdMember = {
      async create({ data }) {
        if (draft.memberships.some((row) => row.householdId === data.householdId && row.userId === data.userId)) {
          throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        }
        const row = { ...data, joinedAt: new Date('2026-11-13T10:00:00Z') };
        draft.memberships.push(row);
        return row;
      },
      async upsert({ where, create }) {
        const key = where.householdId_userId;
        let row = draft.memberships.find((member) => member.householdId === key.householdId && member.userId === key.userId);
        if (!row) row = await this.create({ data: create });
        return row;
      },
      async findUnique({ where }) {
        const key = where.householdId_userId;
        const row = draft.memberships.find((member) => member.householdId === key.householdId && member.userId === key.userId);
        return row ? { ...row } : null;
      },
      async findFirst({ where, orderBy }) {
        const rows = draft.memberships.filter((row) => row.userId === where.userId)
          .sort((a, b) => b.joinedAt - a.joinedAt || (a.householdId > b.householdId ? -1 : 1));
        return rows[0] ? { householdId: rows[0].householdId } : null;
      },
    };
    const product = {
      async findUnique({ where }) { return draft.products.get(where.id.toString()) ?? null; },
    };
    const sharedBasketItem = {
      async findMany({ where }) {
        return draft.items.filter((item) => item.householdId === where.householdId)
          .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
          .map((item) => ({
            ...item,
            product: draft.products.get(item.productId.toString()),
            addedByUser: draft.users.get(item.addedBy),
          }));
      },
      async findUnique({ where }) {
        const key = where.householdId_productId;
        const item = draft.items.find((row) => row.householdId === key.householdId && row.productId === key.productId);
        return item ? { quantity: item.quantity } : null;
      },
      async upsert({ where, create, update }) {
        if (draft.failBasketUpsert) throw new Error('simulated write failure');
        const key = where.householdId_productId;
        let item = draft.items.find((row) => row.householdId === key.householdId && row.productId === key.productId);
        if (item) Object.assign(item, update);
        else {
          item = { id: draft.nextItemId++, ...create, createdAt: new Date('2026-11-13T10:01:00Z') };
          draft.items.push(item);
        }
        return { ...item, product: draft.products.get(item.productId.toString()), addedByUser: draft.users.get(item.addedBy) };
      },
      async update({ where, data }) {
        const item = draft.items.find((row) => row.id === where.id);
        Object.assign(item, data);
        return { ...item, product: draft.products.get(item.productId.toString()), addedByUser: draft.users.get(item.addedBy) };
      },
      async delete({ where }) {
        const index = draft.items.findIndex((row) => row.id === where.id);
        if (index >= 0) draft.items.splice(index, 1);
      },
      async deleteMany({ where }) {
        const before = draft.items.length;
        const ids = where.id?.in;
        draft.items = draft.items.filter((row) => !(row.householdId === where.householdId &&
          (where.id === undefined || (ids ? ids.includes(row.id) : row.id === where.id))));
        return { count: before - draft.items.length };
      },
    };
    return {
      household,
      householdMember,
      product,
      sharedBasketItem,
      async $queryRaw(strings, ...values) {
        const sql = strings.join('?');
        if (sql.includes('FROM public.households')) {
          return draft.households.some((row) => row.id === values[0]) ? [{ id: values[0] }] : [];
        }
        if (sql.includes('FROM public.products')) {
          return draft.products.has(values[0].toString()) ? [{ id: values[0] }] : [];
        }
        if (sql.includes('FROM public.shared_basket_items')) {
          const row = draft.items.find((item) => item.id === values[0] && item.householdId === values[1]);
          return row ? [{ id: row.id, product_id: row.productId }] : [];
        }
        throw new Error(`Unhandled lock SQL: ${sql}`);
      },
    };
  }

  const database = createClient(state);
  database.$transaction = async (callback) => {
    const draft = clone(state);
    const result = await callback(createClient(draft));
    Object.assign(state, draft);
    return result;
  };
  database.state = state;
  return database;
}

async function start(database) {
  const app = express();
  app.use(express.json());
  app.use('/api/households', createHouseholdRouter(database, { authenticate: testAuthentication.authenticate }));
  const server = app.listen(0);
  await once(server, 'listening');
  return { server, base: `http://127.0.0.1:${server.address().port}/api/households` };
}

async function call(base, path, { method = 'GET', userId, role = 'CUSTOMER', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(userId ? { Authorization: `Bearer ${token(userId, role)}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

test('household creation adds the authenticated customer as owner and serializes bigint IDs', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const result = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  assert.equal(result.status, 201);
  assert.equal(typeof result.json.data.id, 'string');
  assert.match(result.json.data.joinCode, /^PC-[A-Z2-9]{4}$/);
  assert.equal(result.json.data.members.length, 1);
  assert.equal(result.json.data.members[0].memberRole, 'owner');
  assert.equal(result.json.data.members[0].displayName, 'Customer A');
  assert.equal('email' in result.json.data.members[0], false);
});

test('customer retrieves the most recently joined household and nonmembers cannot access its basket', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const id = created.json.data.id;
  const own = await call(base, '/', { userId: CUSTOMER_A });
  assert.equal(own.json.data.id, id);
  const denied = await call(base, `/${id}/items`, { userId: CUSTOMER_B });
  assert.equal(denied.status, 404);
  assert.equal(denied.json.success, false);
  const deniedMutation = await call(base, `/${id}/items`, {
    method: 'POST', userId: CUSTOMER_B, body: { productId: '10', quantity: 1 },
  });
  assert.equal(deniedMutation.status, 404);
  assert.equal(database.state.items.length, 0);
});

test('join code creates member access immediately and repeated joins do not duplicate membership', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const joined = await call(base, '/join', { method: 'POST', userId: CUSTOMER_B, body: { joinCode: created.json.data.joinCode.toLowerCase() } });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.data.members.length, 2);
  assert.equal(joined.json.data.members[1].memberRole, 'member');
  await call(base, '/join', { method: 'POST', userId: CUSTOMER_B, body: { joinCode: created.json.data.joinCode } });
  assert.equal(database.state.memberships.length, 2);
});

test('shared basket add aggregates duplicate product, enforces stock, updates and removes items', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const householdId = created.json.data.id;
  const first = await call(base, `/${householdId}/items`, { method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 2 } });
  const second = await call(base, `/${householdId}/items`, { method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 1 } });
  assert.equal(first.status, 200);
  assert.equal(second.json.data.quantity, 3);
  assert.equal(database.state.items.length, 1);
  assert.equal(second.json.data.product.price, '35.50');
  const update = await call(base, `/${householdId}/items/${second.json.data.id}`, { method: 'PATCH', userId: CUSTOMER_A, body: { quantity: 4 } });
  assert.equal(update.json.data.quantity, 4);
  const capped = await call(base, `/${householdId}/items`, { method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 2 } });
  assert.equal(capped.status, 409);
  const removed = await call(base, `/${householdId}/items/${second.json.data.id}`, { method: 'DELETE', userId: CUSTOMER_A });
  assert.equal(removed.status, 200);
  assert.equal(database.state.items.length, 0);
});

test('unknown, unavailable and invalid products or quantities are rejected', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const id = created.json.data.id;
  for (const body of [
    { productId: 'bad', quantity: 1 },
    { productId: '999', quantity: 1 },
    { productId: '11', quantity: 1 },
    { productId: '10', quantity: 0 },
    { productId: '10', quantity: 6 },
    { productId: '10', quantity: 2147483648 },
  ]) {
    const response = await call(base, `/${id}/items`, { method: 'POST', userId: CUSTOMER_A, body });
    assert.ok(response.status === 400 || response.status === 404 || response.status === 409);
  }
  assert.equal(database.state.items.length, 0);
});

test('shared basket add and update enforce the product purchase limit independently of stock', async (t) => {
  const database = makeDatabase();
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const householdId = created.json.data.id;

  const aboveLimit = await call(base, `/${householdId}/items`, {
    method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 5 },
  });
  assert.equal(aboveLimit.status, 409);
  assert.equal(database.state.items.length, 0);

  const atLimit = await call(base, `/${householdId}/items`, {
    method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 4 },
  });
  assert.equal(atLimit.status, 200);
  const updateAboveLimit = await call(base, `/${householdId}/items/${atLimit.json.data.id}`, {
    method: 'PATCH', userId: CUSTOMER_A, body: { quantity: 5 },
  });
  assert.equal(updateAboveLimit.status, 409);
  assert.equal(database.state.items[0].quantity, 4);
});

test('failed item write rolls back the transaction', async (t) => {
  const database = makeDatabase({ failBasketUpsert: true });
  const { server, base } = await start(database);
  t.after(() => server.close());
  const created = await call(base, '/', { method: 'POST', userId: CUSTOMER_A, body: { name: 'Reddy Home' } });
  const response = await call(base, `/${created.json.data.id}/items`, { method: 'POST', userId: CUSTOMER_A, body: { productId: '10', quantity: 1 } });
  assert.equal(response.status, 500);
  assert.equal(database.state.items.length, 0);
});

test('unauthenticated and non-customer requests are rejected', async (t) => {
  const { server, base } = await start(makeDatabase());
  t.after(() => server.close());
  assert.equal((await call(base, '/')).status, 401);
  assert.equal((await call(base, '/', { userId: CUSTOMER_A, role: 'ADMIN' })).status, 403);
});

test('application mounts the household API under /api/households', async (t) => {
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/households`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).success, false);
});
