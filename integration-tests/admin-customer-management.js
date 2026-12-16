import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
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

async function fixture() {
  const users = [];
  const makeUser = async (role, label, isActive = true) => {
    const user = await prisma.user.create({
      data: {
        fullName: `${label} ${randomUUID().slice(0, 6)}`,
        email: `${randomUUID()}@admin-customer.integration.test`,
        passwordHash: 'integration-only',
        role,
        isActive,
      },
    });
    users.push(user);
    return user;
  };
  const admin = await makeUser('ADMIN', 'Admin');
  const customer = await makeUser('CUSTOMER', 'Customer');
  const inactiveCustomer = await makeUser('CUSTOMER', 'Inactive', false);
  const deliveryPartner = await makeUser('DELIVERY_PARTNER', 'Delivery');
  const address = await prisma.customerAddress.create({
    data: {
      userId: customer.id,
      id: randomUUID(),
      tag: 'Home',
      houseNo: '9 Integration Lane',
      area: 'Test Area',
      landmark: '',
      recipientName: customer.fullName,
      phoneNumber: `+1-555-${randomUUID().slice(0, 7)}`,
      isDefault: true,
    },
  });
  const token = authentication.issueToken(admin.id, 'ADMIN');
  return { users, admin, customer, inactiveCustomer, deliveryPartner, address, token };
}

async function cleanup(data) {
  await prisma.customerAccountStatusChange.deleteMany({ where: { OR: [{ customerId: { in: data.users.map((user) => user.id) } }, { adminUserId: { in: data.users.map((user) => user.id) } }] } });
  await prisma.customerAddress.deleteMany({ where: { userId: { in: data.users.map((user) => user.id) } } });
  await prisma.user.deleteMany({ where: { id: { in: data.users.map((user) => user.id) } } });
}

async function withServer(database, callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(database, { authenticate: authentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, token, path, { method = 'GET', body } = {}) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

async function withFixture(callback) {
  const data = await fixture();
  try { await callback(data); }
  finally { await cleanup(data); }
}

test('PostgreSQL customer listing filters roles and supports name, email, and address phone search', async () => {
  await withFixture(async ({ customer, inactiveCustomer, deliveryPartner, token, address }) => {
    await withServer(prisma, async (base) => {
      const list = await request(base, token, '/api/admin/customers?limit=1&page=1');
      assert.equal(list.status, 200);
      assert.ok(list.json.pagination.total >= 2);
      assert.equal('phone_number' in list.json.data[0], false);
      assert.equal((await request(base, token, `/api/admin/customers?q=${encodeURIComponent(customer.fullName)}`)).json.data[0].id, customer.id);
      assert.equal((await request(base, token, `/api/admin/customers?q=${encodeURIComponent(customer.email)}`)).json.data[0].id, customer.id);
      assert.equal((await request(base, token, `/api/admin/customers?q=${encodeURIComponent(address.phoneNumber)}`)).json.data[0].id, customer.id);
      assert.equal((await request(base, token, `/api/admin/customers?q=${encodeURIComponent(deliveryPartner.email)}`)).json.data.length, 0);
      const inactive = await request(base, token, `/api/admin/customers?q=${encodeURIComponent(inactiveCustomer.email)}`);
      assert.equal(inactive.json.data[0].is_active, false);
    });
  });
});

test('PostgreSQL customer detail returns delivery address and safe order count only', async () => {
  await withFixture(async ({ customer, address, token }) => {
    await withServer(prisma, async (base) => {
      const response = await request(base, token, `/api/admin/customers/${customer.id}`);
      assert.equal(response.status, 200);
      assert.equal(response.json.data.id, customer.id);
      assert.equal(response.json.data.addresses[0].id, address.id);
      assert.equal(response.json.data.addresses[0].phone_number, address.phoneNumber);
      assert.equal(response.json.data.order_count, 0);
      assert.equal('passwordHash' in response.json.data, false);
      assert.equal('passwordHash' in response.json.data.addresses[0], false);
      assert.equal((await request(base, token, `/api/admin/customers/${randomUUID()}`)).status, 404);
    });
  });
});

test('PostgreSQL status updates, no-op behavior, role scope and audit attribution', async () => {
  await withFixture(async ({ admin, customer, inactiveCustomer, deliveryPartner, token }) => {
    await withServer(prisma, async (base) => {
      const changed = await request(base, token, `/api/admin/customers/${customer.id}/status`, { method: 'PATCH', body: { isActive: false, reason: 'Customer requested suspension' } });
      assert.equal(changed.status, 200);
      assert.equal(changed.json.data.customer.is_active, false);
      assert.equal(changed.json.data.changed, true);
      const record = await prisma.customerAccountStatusChange.findFirst({ where: { customerId: customer.id } });
      assert.equal(record.adminUserId, admin.id);
      assert.equal(record.previousIsActive, true);
      assert.equal(record.newIsActive, false);

      const noOp = await request(base, token, `/api/admin/customers/${customer.id}/status`, { method: 'PATCH', body: { isActive: false, reason: 'No state change' } });
      assert.equal(noOp.status, 200);
      assert.equal(noOp.json.data.changed, false);
      assert.equal(await prisma.customerAccountStatusChange.count({ where: { customerId: customer.id } }), 1);

      assert.equal((await request(base, token, `/api/admin/customers/${deliveryPartner.id}/status`, { method: 'PATCH', body: { isActive: false, reason: 'must not alter' } })).status, 404);
      assert.equal((await request(base, token, `/api/admin/customers/${admin.id}/status`, { method: 'PATCH', body: { isActive: false, reason: 'self' } })).status, 403);
      assert.equal((await prisma.user.findUnique({ where: { id: deliveryPartner.id } })).isActive, true);
      assert.equal((await prisma.user.findUnique({ where: { id: admin.id } })).isActive, true);

      const activated = await request(base, token, `/api/admin/customers/${inactiveCustomer.id}/status`, { method: 'PATCH', body: { isActive: true, reason: 'Reactivated after review' } });
      assert.equal(activated.status, 200);
      assert.equal(activated.json.data.customer.is_active, true);
      assert.equal((await prisma.customerAccountStatusChange.findFirst({ where: { customerId: inactiveCustomer.id } })).adminUserId, admin.id);
    });
  });
});

test('PostgreSQL transaction rolls status back when audit insertion fails', async () => {
  await withFixture(async ({ customer, token }) => {
    const failingDatabase = {
      user: prisma.user,
      customerAccountStatusChange: prisma.customerAccountStatusChange,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        user: tx.user,
        customerAccountStatusChange: { create: async () => { throw new Error('injected audit failure'); } },
      })),
    };
    await withServer(failingDatabase, async (base) => {
      const response = await request(base, token, `/api/admin/customers/${customer.id}/status`, { method: 'PATCH', body: { isActive: false, reason: 'Rollback check' } });
      assert.equal(response.status, 500);
      assert.equal((await prisma.user.findUnique({ where: { id: customer.id } })).isActive, true);
      assert.equal(await prisma.customerAccountStatusChange.count({ where: { customerId: customer.id } }), 0);
    });
  });
});

test('PostgreSQL conditional status update cannot change a target whose role changes concurrently', async () => {
  await withFixture(async ({ customer, token }) => {
    const updateReached = deferred();
    const resumeUpdate = deferred();
    const databaseWithBarrier = {
      user: prisma.user,
      customerAccountStatusChange: prisma.customerAccountStatusChange,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        user: {
          findUnique: (args) => tx.user.findUnique(args),
          updateMany: async (args) => {
            updateReached.resolve();
            await resumeUpdate.promise;
            return tx.user.updateMany(args);
          },
        },
        customerAccountStatusChange: tx.customerAccountStatusChange,
      })),
    };
    await withServer(databaseWithBarrier, async (base) => {
      const responsePromise = request(base, token, `/api/admin/customers/${customer.id}/status`, {
        method: 'PATCH', body: { isActive: false, reason: 'Role changed during request' },
      });
      await updateReached.promise;
      await prisma.user.update({ where: { id: customer.id }, data: { role: 'ADMIN' } });
      resumeUpdate.resolve();
      const response = await responsePromise;
      assert.equal(response.status, 409);
      const current = await prisma.user.findUnique({ where: { id: customer.id }, select: { role: true, isActive: true } });
      assert.equal(current.role, 'ADMIN');
      assert.equal(current.isActive, true);
      assert.equal(await prisma.customerAccountStatusChange.count({ where: { customerId: customer.id } }), 0);
    });
  });
});

test('Concurrent PostgreSQL status changes use the isActive compare-and-set condition', async () => {
  await withFixture(async ({ customer, token }) => {
    const bothAtUpdate = deferred();
    let waiters = 0;
    const databaseWithBarrier = {
      user: prisma.user,
      customerAccountStatusChange: prisma.customerAccountStatusChange,
      $transaction: (callback) => prisma.$transaction((tx) => callback({
        user: {
          findUnique: (args) => tx.user.findUnique(args),
          updateMany: async (args) => {
            waiters += 1;
            if (waiters === 2) bothAtUpdate.resolve();
            await bothAtUpdate.promise;
            return tx.user.updateMany(args);
          },
        },
        customerAccountStatusChange: tx.customerAccountStatusChange,
      })),
    };
    await withServer(databaseWithBarrier, async (base) => {
      const path = `/api/admin/customers/${customer.id}/status`;
      const [first, second] = await Promise.all([
        request(base, token, path, { method: 'PATCH', body: { isActive: false, reason: 'Concurrent suspension' } }),
        request(base, token, path, { method: 'PATCH', body: { isActive: false, reason: 'Concurrent second suspension' } }),
      ]);
      assert.deepEqual([first.status, second.status].sort(), [200, 409]);
      const customerAfter = await prisma.user.findUnique({ where: { id: customer.id }, select: { isActive: true } });
      assert.equal(customerAfter.isActive, false);
      assert.equal(await prisma.customerAccountStatusChange.count({ where: { customerId: customer.id } }), 1);
    });
  });
});
