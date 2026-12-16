import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import { createQuickOrderModeRouter } from '../src/modules/quick-order-mode/quick-order-mode.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const TEST_SECRET = 'quick-order-mode-api-test-secret';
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

function makeProduct(id, name = `Product ${id}`) {
  return {
    id: BigInt(id),
    name,
    price: new Prisma.Decimal('12.35'),
    imageUrl: `https://example.test/${id}.png`,
    stockQuantity: 7,
    isAvailable: true,
  };
}

function makeMode({
  id = 'mode-a',
  userId = CUSTOMER_A,
  isPredefined = false,
  items = [],
} = {}) {
  const now = new Date('2026-11-13T10:00:00.000Z');
  return {
    id,
    userId,
    name: 'Essentials custom',
    iconName: 'custom',
    tagline: 'Weekday items',
    isPredefined,
    createdAt: now,
    updatedAt: now,
    items: items.map((item, index) => ({
      id: item.id ?? `item-${index}`,
      modeId: id,
      productId: item.productId,
      quantity: item.quantity,
      createdAt: now,
    })),
  };
}

function createDatabase({
  modes = [],
  products = [makeProduct(1), makeProduct('9223372036854775806', 'Big ID product')],
  failItemCreate = false,
} = {}) {
  const state = {
    modes: modes.map((mode) => ({ ...mode, items: [...mode.items] })),
    products: products.map((product) => ({ ...product })),
  };
  let transactionQueue = Promise.resolve();

  function cloneState() {
    return {
      modes: state.modes.map((mode) => ({ ...mode, items: [...mode.items] })),
      products: [...state.products],
    };
  }

  function productModel(draft) {
    return {
      async findMany({ where }) {
        const ids = new Set(where.id.in.map((id) => id.toString()));
        return draft.products
          .filter((product) => ids.has(product.id.toString()))
          .map((product) => ({ ...product }));
      },
    };
  }

  function modeModel(draft) {
    return {
      async findMany({ where, orderBy, include }) {
        assert.equal(typeof where.userId, 'string');
        const result = draft.modes
          .filter((mode) => mode.userId === where.userId)
          .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
          .map((mode) => ({ ...mode, items: [...mode.items] }));
        return include ? result : result.map(({ items, ...mode }) => mode);
      },
      async findFirst({ where, include }) {
        const mode = draft.modes.find(
          (row) => row.id === where.id && row.userId === where.userId,
        );
        if (!mode) return null;
        return include ? { ...mode, items: [...mode.items] } : mode;
      },
      async findUnique({ where, select, include }) {
        const mode = draft.modes.find((row) => row.id === where.id);
        if (!mode) return null;
        if (select) {
          return {
            id: mode.id,
            userId: mode.userId,
            isPredefined: mode.isPredefined,
          };
        }
        return include ? { ...mode, items: [...mode.items] } : mode;
      },
      async create({ data }) {
        const mode = { ...data, items: [] };
        draft.modes.push(mode);
        return mode;
      },
      async update({ where, data }) {
        const mode = draft.modes.find((row) => row.id === where.id);
        if (!mode) throw new Error('Mode disappeared.');
        Object.assign(mode, data);
        return mode;
      },
      async delete({ where }) {
        const index = draft.modes.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error('Mode disappeared.');
        return draft.modes.splice(index, 1)[0];
      },
    };
  }

  function createTransaction(draft) {
    return {
      product: productModel(draft),
      quickOrderMode: modeModel(draft),
      quickOrderModeItem: {
        async createMany({ data }) {
          if (failItemCreate) throw new Error('Injected item insertion failure.');
          const mode = draft.modes.find((row) => row.id === data[0]?.modeId);
          if (!mode) throw new Error('Mode missing.');
          mode.items.push(...data.map((item) => ({
            ...item,
            createdAt: new Date('2026-11-13T10:05:00.000Z'),
          })));
          return { count: data.length };
        },
        async deleteMany({ where }) {
          const mode = draft.modes.find((row) => row.id === where.modeId);
          if (!mode) return { count: 0 };
          const count = mode.items.length;
          mode.items = [];
          return { count };
        },
      },
      async $queryRaw(strings, ...values) {
        const query = strings.join('?');
        assert.match(query, /FOR UPDATE/);
        const [id, userId] = values;
        const mode = draft.modes.find((row) => row.id === id && row.userId === userId);
        return mode ? [{ id }] : [];
      },
    };
  }

  return {
    state,
    product: productModel(state),
    quickOrderMode: modeModel(state),
    async $transaction(callback) {
      const previous = transactionQueue;
      let release;
      transactionQueue = new Promise((resolve) => { release = resolve; });
      await previous;
      const draft = cloneState();
      try {
        const result = await callback(createTransaction(draft));
        Object.assign(state, draft);
        return result;
      } finally {
        release();
      }
    },
  };
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/quick-order-modes', createQuickOrderModeRouter(database, { authenticate: testAuthentication.authenticate }));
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

const createPayload = (overrides = {}) => ({
  name: 'Weekday Essentials',
  iconName: 'custom',
  tagline: 'Everyday staples',
  items: [{ productId: '1', quantity: 2 }],
  ...overrides,
});

test('app mounts the customer quick-order modes API', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    const response = await request(`http://127.0.0.1:${port}/api/quick-order-modes`);
    assert.equal(response.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('lists only the authenticated customer modes with safe product data', async () => {
  const database = createDatabase({
    modes: [
      makeMode({ items: [{ productId: '9223372036854775806', quantity: 3 }] }),
      makeMode({ id: 'mode-b', userId: CUSTOMER_B }),
    ],
  });
  await withApi(database, async (url) => {
    const response = await request(url, { userToken: token() });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].id, 'mode-a');
    assert.equal(data[0].items[0].productId, '9223372036854775806');
    assert.deepEqual(data[0].items[0].product, {
      id: '9223372036854775806',
      name: 'Big ID product',
      price: '12.35',
      imageUrl: 'https://example.test/9223372036854775806.png',
      stockQuantity: 7,
      isAvailable: true,
    });
  });
});

test('creates a mode with unique aggregated product items', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    const response = await request(url, {
      userToken: token(),
      method: 'POST',
      body: createPayload({
        items: [
          { productId: '1', quantity: 2 },
          { productId: 1, quantity: 3 },
        ],
      }),
    });
    assert.equal(response.status, 201);
    const { data } = await response.json();
    assert.equal(typeof data.id, 'string');
    assert.equal(data.name, 'Weekday Essentials');
    assert.equal(data.isPredefined, false);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].productId, '1');
    assert.equal(data.items[0].quantity, 5);
    assert.equal(database.state.modes[0].userId, CUSTOMER_A);
  });
});

test('retrieves one owned mode and updates its fields and item set', async () => {
  const database = createDatabase({
    modes: [makeMode({ items: [{ productId: '1', quantity: 1 }] })],
  });
  await withApi(database, async (url) => {
    const detail = await request(`${url}/mode-a`, { userToken: token() });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).data.items[0].quantity, 1);

    const update = await request(`${url}/mode-a`, {
      userToken: token(),
      method: 'PUT',
      body: createPayload({
        name: 'Updated groceries',
        tagline: 'Updated tagline',
        items: [{ productId: '9223372036854775806', quantity: 4 }],
      }),
    });
    assert.equal(update.status, 200);
    const { data } = await update.json();
    assert.equal(data.name, 'Updated groceries');
    assert.equal(data.tagline, 'Updated tagline');
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].productId, '9223372036854775806');
    assert.equal(data.items[0].quantity, 4);
  });
});

test('deletes an owned custom mode', async () => {
  const database = createDatabase({ modes: [makeMode({ items: [{ productId: '1', quantity: 1 }] })] });
  await withApi(database, async (url) => {
    const response = await request(`${url}/mode-a`, {
      userToken: token(),
      method: 'DELETE',
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { id: 'mode-a', deleted: true });
    assert.equal(database.state.modes.length, 0);
  });
});

test('requires a customer JWT for every endpoint', async () => {
  await withApi(createDatabase(), async (url) => {
    assert.equal((await request(url)).status, 401);
    assert.equal((await request(url, { method: 'POST', body: createPayload() })).status, 401);
    assert.equal((await request(`${url}/mode-a`, { method: 'GET' })).status, 401);
    assert.equal((await request(`${url}/mode-a`, {
      method: 'PUT', body: createPayload(),
    })).status, 401);
    assert.equal((await request(`${url}/mode-a`, { method: 'DELETE' })).status, 401);
    assert.equal((await request(url, { userToken: token(CUSTOMER_A, 'ADMIN') })).status, 403);
  });
});

test('does not expose or change another customer mode', async () => {
  const database = createDatabase({ modes: [makeMode({ userId: CUSTOMER_B })] });
  await withApi(database, async (url) => {
    assert.equal((await request(`${url}/mode-a`, { userToken: token() })).status, 404);
    assert.equal((await request(`${url}/mode-a`, {
      userToken: token(), method: 'PUT', body: createPayload(),
    })).status, 404);
    assert.equal((await request(`${url}/mode-a`, {
      userToken: token(), method: 'DELETE',
    })).status, 404);
    assert.equal(database.state.modes[0].userId, CUSTOMER_B);
  });
});

test('rejects invalid product IDs, unknown products, and invalid quantities', async () => {
  const database = createDatabase();
  await withApi(database, async (url) => {
    const spoofedOwner = await request(url, {
      userToken: token(),
      method: 'POST',
      body: createPayload({ userId: CUSTOMER_B }),
    });
    assert.equal(spoofedOwner.status, 400);
    for (const items of [
      [{ productId: '-1', quantity: 1 }],
      [{ productId: '9223372036854775808', quantity: 1 }],
      [{ productId: '999', quantity: 1 }],
      [{ productId: '1', quantity: 0 }],
      [{ productId: '1', quantity: 1.5 }],
      [{ productId: '1', quantity: 2147483648 }],
    ]) {
      const response = await request(url, {
        userToken: token(), method: 'POST', body: createPayload({ items }),
      });
      assert.ok([400, 422].includes(response.status));
      assert.equal((await response.json()).success, false);
    }
    assert.equal(database.state.modes.length, 0);
  });
});

test('built-in modes cannot be updated or deleted', async () => {
  const database = createDatabase({ modes: [makeMode({ isPredefined: true })] });
  await withApi(database, async (url) => {
    const update = await request(`${url}/mode-a`, {
      userToken: token(), method: 'PUT', body: createPayload(),
    });
    assert.equal(update.status, 409);
    const remove = await request(`${url}/mode-a`, {
      userToken: token(), method: 'DELETE',
    });
    assert.equal(remove.status, 409);
    assert.equal(database.state.modes.length, 1);
  });
});

test('failed item insertion rolls back the parent mode transaction', async () => {
  const database = createDatabase({ failItemCreate: true });
  await withApi(database, async (url) => {
    const response = await request(url, {
      userToken: token(), method: 'POST', body: createPayload(),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(database.state.modes, []);
  });
});

test('failed item replacement rolls back mode fields and original items', async () => {
  const initial = makeMode({ items: [{ productId: '1', quantity: 2 }] });
  const database = createDatabase({ modes: [initial], failItemCreate: true });
  await withApi(database, async (url) => {
    const response = await request(`${url}/mode-a`, {
      userToken: token(),
      method: 'PUT',
      body: createPayload({ name: 'Must roll back', items: [{ productId: '1', quantity: 5 }] }),
    });
    assert.equal(response.status, 500);
    assert.equal(database.state.modes[0].name, 'Essentials custom');
    assert.equal(database.state.modes[0].items.length, 1);
    assert.equal(database.state.modes[0].items[0].quantity, 2);
  });
});
