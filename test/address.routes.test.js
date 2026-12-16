import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import app from '../src/app.js';
import { createAddressRouter } from '../src/modules/address/address.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const TEST_SECRET = 'address-api-test-secret';
const CUSTOMER_A = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_B = '22222222-2222-4222-8222-222222222222';
const originalJwtSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = TEST_SECRET;
const testAuthentication = createTestAuthentication(TEST_SECRET);

after(() => {
  if (originalJwtSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalJwtSecret;
  }
});

function token(userId = CUSTOMER_A, role = 'CUSTOMER') {
  return testAuthentication.issueToken(userId, role);
}

function createDatabase(initialAddresses = []) {
  const rows = new Map();
  const keyFor = (userId, id) => `${userId}:${id}`;

  for (const address of initialAddresses) {
    rows.set(keyFor(address.userId, address.id), { ...address });
  }

  function notFoundError() {
    return Object.assign(new Error('Record not found'), { code: 'P2025' });
  }

  const customerAddress = {
    async findMany({ where, orderBy }) {
      assert.deepEqual(orderBy, { createdAt: 'asc' });
      return [...rows.values()]
        .filter((address) => address.userId === where.userId)
        .sort((left, right) => left.createdAt - right.createdAt)
        .map((address) => ({ ...address }));
    },
    async create({ data }) {
      const key = keyFor(data.userId, data.id);
      if (rows.has(key)) {
        throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
      }
      const address = { createdAt: new Date(), ...data };
      rows.set(key, address);
      return { ...address };
    },
    async update({ where, data }) {
      const { userId, id } = where.userId_id;
      const key = keyFor(userId, id);
      const address = rows.get(key);
      if (!address) throw notFoundError();
      Object.assign(address, data);
      return { ...address };
    },
    async delete({ where }) {
      const { userId, id } = where.userId_id;
      const key = keyFor(userId, id);
      const address = rows.get(key);
      if (!address) throw notFoundError();
      rows.delete(key);
      return { ...address };
    },
  };

  return { customerAddress, rows };
}

async function withApi(database, callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/addresses', createAddressRouter(database, { authenticate: testAuthentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  try {
    await callback(`http://127.0.0.1:${port}/api/addresses`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('app registers the address router at /api/addresses', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  try {
    const response = await request(
      `http://127.0.0.1:${port}/api/addresses`,
    );
    assert.equal(response.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

function addressPayload(overrides = {}) {
  return {
    tag: 'Home',
    houseNo: '10 Main Street',
    area: 'Downtown',
    landmark: '',
    recipientName: 'Customer One',
    phoneNumber: '+91 98765 43210',
    ...overrides,
  };
}

async function request(url, { method = 'GET', userToken, body } = {}) {
  const headers = { connection: 'close' };
  if (userToken) headers.authorization = `Bearer ${userToken}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('all address routes reject unauthenticated requests', async () => {
  await withApi(createDatabase(), async (baseUrl) => {
    const cases = [
      ['GET', baseUrl],
      ['POST', baseUrl, addressPayload()],
      ['PUT', `${baseUrl}/address-1`, addressPayload()],
      ['DELETE', `${baseUrl}/address-1`],
    ];

    for (const [method, url, body] of cases) {
      const response = await request(url, { method, body });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).success, false);
    }
  });
});

test('address routes reject non-customer roles', async () => {
  await withApi(createDatabase(), async (baseUrl) => {
    const response = await request(baseUrl, {
      userToken: token(CUSTOMER_A, 'ADMIN'),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      success: false,
      message: 'You do not have permission to access this resource',
    });
  });
});

test('customers create and list only their own addresses with server-generated IDs', async () => {
  const database = createDatabase();
  await withApi(database, async (baseUrl) => {
    const createdResponse = await request(baseUrl, {
      method: 'POST',
      userToken: token(CUSTOMER_A),
      body: addressPayload(),
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    assert.equal(created.success, true);
    assert.match(
      created.data.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    assert.deepEqual(
      {
        tag: created.data.tag,
        house_no: created.data.house_no,
        area: created.data.area,
        landmark: created.data.landmark,
        recipient_name: created.data.recipient_name,
        phone_number: created.data.phone_number,
        is_default: created.data.is_default,
      },
      {
        tag: 'Home',
        house_no: '10 Main Street',
        area: 'Downtown',
        landmark: '',
        recipient_name: 'Customer One',
        phone_number: '+91 98765 43210',
        is_default: false,
      },
    );
    assert.equal(typeof created.data.created_at, 'string');
    assert.equal(Object.hasOwn(created.data, 'userId'), false);

    const ownList = await request(baseUrl, { userToken: token(CUSTOMER_A) });
    assert.deepEqual((await ownList.json()).data, [created.data]);

    const otherList = await request(baseUrl, { userToken: token(CUSTOMER_B) });
    assert.deepEqual((await otherList.json()).data, []);
  });
});

test('PUT updates an address through its composite owner key', async () => {
  const database = createDatabase([
    {
      userId: CUSTOMER_A,
      id: 'legacy-address-id',
      tag: 'Home',
      houseNo: 'Old house',
      area: 'Old area',
      landmark: '',
      recipientName: 'Customer One',
      phoneNumber: '1234567890',
      isDefault: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  ]);
  await withApi(database, async (baseUrl) => {
    const response = await request(`${baseUrl}/legacy-address-id`, {
      method: 'PUT',
      userToken: token(CUSTOMER_A),
      body: addressPayload({
        houseNo: 'Updated house',
        area: 'Updated area',
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.house_no, 'Updated house');
    assert.equal(body.data.area, 'Updated area');
    assert.equal(body.data.is_default, true);
  });
});

test('customers cannot update or delete another customer address', async () => {
  const existing = {
    userId: CUSTOMER_A,
    id: 'owned-by-a',
    tag: 'Home',
    houseNo: '10 Main Street',
    area: 'Downtown',
    landmark: '',
    recipientName: 'Customer One',
    phoneNumber: '1234567890',
    isDefault: false,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const database = createDatabase([existing]);
  await withApi(database, async (baseUrl) => {
    const updateResponse = await request(`${baseUrl}/${existing.id}`, {
      method: 'PUT',
      userToken: token(CUSTOMER_B),
      body: addressPayload({ houseNo: 'Hijacked address' }),
    });
    assert.equal(updateResponse.status, 404);

    const deleteResponse = await request(`${baseUrl}/${existing.id}`, {
      method: 'DELETE',
      userToken: token(CUSTOMER_B),
    });
    assert.equal(deleteResponse.status, 404);
    assert.deepEqual(database.rows.get(`${CUSTOMER_A}:${existing.id}`), existing);
  });
});

test('DELETE removes an owned address and missing addresses return 404', async () => {
  const existing = {
    userId: CUSTOMER_A,
    id: 'address-to-delete',
    tag: 'Work',
    houseNo: 'Office 2',
    area: 'Business District',
    landmark: '',
    recipientName: 'Customer One',
    phoneNumber: '1234567890',
    isDefault: false,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const database = createDatabase([existing]);
  await withApi(database, async (baseUrl) => {
    const deleted = await request(`${baseUrl}/${existing.id}`, {
      method: 'DELETE',
      userToken: token(CUSTOMER_A),
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).data.id, existing.id);
    assert.equal(database.rows.has(`${CUSTOMER_A}:${existing.id}`), false);

    for (const [method, body] of [
      ['PUT', addressPayload()],
      ['DELETE', undefined],
    ]) {
      const response = await request(`${baseUrl}/missing-address`, {
        method,
        userToken: token(CUSTOMER_A),
        body,
      });
      assert.equal(response.status, 404);
      assert.equal((await response.json()).success, false);
    }
  });
});

test('creation and update reject blank, invalid, oversized, and ownership fields', async () => {
  const database = createDatabase();
  await withApi(database, async (baseUrl) => {
    const invalidBodies = [
      addressPayload({ tag: '   ' }),
      addressPayload({ houseNo: 12 }),
      addressPayload({ area: 'x'.repeat(256) }),
      addressPayload({ recipientName: '' }),
      addressPayload({ phoneNumber: null }),
      addressPayload({ landmark: 12 }),
      addressPayload({ userId: CUSTOMER_B }),
      addressPayload({ createdAt: '2026-01-01T00:00:00.000Z' }),
      addressPayload({ id: 'client-controlled-id' }),
      [],
    ];

    for (const body of invalidBodies) {
      const response = await request(baseUrl, {
        method: 'POST',
        userToken: token(CUSTOMER_A),
        body,
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
    }

    const invalidUpdate = await request(`${baseUrl}/existing-id`, {
      method: 'PUT',
      userToken: token(CUSTOMER_A),
      body: addressPayload({ area: '  ' }),
    });
    assert.equal(invalidUpdate.status, 400);
    assert.equal(database.rows.size, 0);
  });
});

test('database failures return generic errors without internal details', async () => {
  const database = {
    customerAddress: {
      async findMany() {
        throw Object.assign(new Error('sensitive database detail'), {
          code: 'P1001',
        });
      },
    },
  };
  await withApi(database, async (baseUrl) => {
    const response = await request(baseUrl, { userToken: token(CUSTOMER_A) });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      success: false,
      message: 'Unable to fetch addresses.',
    });
  });
});
