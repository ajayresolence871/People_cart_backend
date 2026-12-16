import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { createAdminRouter } from '../src/modules/admin/admin.routes.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'admin-customers-test-secret';
const ADMIN = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const CUSTOMER_INACTIVE = '44444444-4444-4444-8444-444444444444';
const DELIVERY = '33333333-3333-4333-8333-333333333333';
const ADMIN_OTHER = '55555555-5555-4555-8555-555555555555';
const previousSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;
const auth = createTestAuthentication(SECRET);

after(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

function makeUser(id, role, isActive, fullName, email) {
  return {
    id, role, isActive, fullName, email,
    passwordHash: 'must-never-be-returned',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    addresses: [], orders: [],
  };
}

function setup({ failAudit = false, statusConflict = false, failList = false } = {}) {
  const state = {
    users: [
      makeUser(CUSTOMER, 'CUSTOMER', true, 'Asha Customer', 'asha@example.test'),
      makeUser(CUSTOMER_INACTIVE, 'CUSTOMER', false, 'Bala Customer', 'bala@example.test'),
      makeUser(ADMIN, 'ADMIN', true, 'Admin User', 'admin@example.test'),
      makeUser(ADMIN_OTHER, 'ADMIN', true, 'Other Admin', 'admin2@example.test'),
      makeUser(DELIVERY, 'DELIVERY_PARTNER', true, 'Driver User', 'driver@example.test'),
    ],
    statusChanges: [],
  };
  state.users[0].addresses.push({
    id: 'address-1', tag: 'Home', houseNo: '12 Main Road', area: 'North', landmark: '',
    recipientName: 'Asha Customer', phoneNumber: '+919876543210', isDefault: true,
    createdAt: new Date('2026-01-03T00:00:00.000Z'),
  });
  state.users[0].orders.push({ id: 1n });
  const calls = { list: [], updateMany: [], auditCreate: [] };

  const serializeSafeUser = (user, includeAddresses = false) => ({
    id: user.id, fullName: user.fullName, email: user.email, role: user.role,
    isActive: user.isActive, createdAt: user.createdAt, updatedAt: user.updatedAt,
    _count: { orders: user.orders.length },
    ...(includeAddresses ? { addresses: user.addresses.map((row) => ({ ...row })) } : {}),
  });
  const matchesWhere = (user, where) => {
    if (where.role && user.role !== where.role) return false;
    if (!where.OR) return true;
    return where.OR.some((clause) => {
      if (clause.fullName) return user.fullName.toLowerCase().includes(clause.fullName.contains.toLowerCase());
      if (clause.email) return user.email.toLowerCase().includes(clause.email.contains.toLowerCase());
      if (clause.addresses) return user.addresses.some((address) => address.phoneNumber.toLowerCase().includes(clause.addresses.some.phoneNumber.contains.toLowerCase()));
      return false;
    });
  };

  const db = {
    user: {
      async count({ where }) {
        calls.list.push({ kind: 'count', where });
        if (failList) throw new Error('private database detail');
        return state.users.filter((user) => matchesWhere(user, where)).length;
      },
      async findMany(args) {
        calls.list.push({ kind: 'findMany', ...args });
        if (failList) throw new Error('private database detail');
        return state.users.filter((user) => matchesWhere(user, args.where))
          .sort((a, b) => a.fullName.localeCompare(b.fullName) || a.id.localeCompare(b.id))
          .slice(args.skip, args.skip + args.take)
          .map((user) => serializeSafeUser(user));
      },
      async findFirst({ where }) {
        const user = state.users.find((item) => item.id === where.id && item.role === where.role);
        return user ? serializeSafeUser(user, true) : null;
      },
      async findUnique({ where }) {
        const user = state.users.find((item) => item.id === where.id);
        if (!user) return null;
        if (where.role && user.role !== where.role) return null;
        if (where.isActive !== undefined && user.isActive !== where.isActive) return null;
        return serializeSafeUser(user);
      },
      async updateMany({ where, data }) {
        calls.updateMany.push({ where, data });
        if (statusConflict) return { count: 0 };
        const user = state.users.find((item) => item.id === where.id && item.role === where.role && item.isActive === where.isActive);
        if (!user) return { count: 0 };
        user.isActive = data.isActive;
        return { count: 1 };
      },
    },
    customerAccountStatusChange: { async create({ data }) {
      calls.auditCreate.push(data);
      if (failAudit) throw new Error('private database detail');
      const record = { id: `change-${state.statusChanges.length + 1}`, ...data, createdAt: new Date('2026-02-01T00:00:00.000Z') };
      state.statusChanges.push(record);
      return record;
    } },
  };
  db.$transaction = async (callback) => {
    const snapshot = structuredClone(state);
    const txUser = {
      async findUnique({ where }) {
        const user = snapshot.users.find((item) => item.id === where.id);
        if (!user || (where.role && user.role !== where.role) || (where.isActive !== undefined && user.isActive !== where.isActive)) return null;
        return serializeSafeUser(user);
      },
      async updateMany({ where, data }) {
        calls.updateMany.push({ where, data });
        if (statusConflict) return { count: 0 };
        const user = snapshot.users.find((item) => item.id === where.id && item.role === where.role && item.isActive === where.isActive);
        if (!user) return { count: 0 };
        user.isActive = data.isActive;
        return { count: 1 };
      },
    };
    const tx = {
      user: txUser,
      customerAccountStatusChange: {
        async create({ data }) {
          calls.auditCreate.push(data);
          if (failAudit) throw new Error('private database detail');
          const record = { id: `change-${snapshot.statusChanges.length + 1}`, ...data, createdAt: new Date('2026-02-01T00:00:00.000Z') };
          snapshot.statusChanges.push(record);
          return record;
        },
      },
    };
    const result = await callback(tx);
    state.users = snapshot.users;
    state.statusChanges = snapshot.statusChanges;
    return result;
  };

  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(db, { authenticate: auth.authenticate }));
  return { app, state, calls };
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, path, { role, method = 'GET', body } = {}) {
  const userId = role === 'ADMIN' ? ADMIN : role === 'CUSTOMER' ? CUSTOMER : DELIVERY;
  const headers = role ? { authorization: `Bearer ${auth.issueToken(userId, role)}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: await response.json() };
}

test('Admin customer listing paginates stably, includes inactive customers and searches name/email/address phone', async () => {
  const { app, calls } = setup();
  await withServer(app, async (base) => {
    const listing = await request(base, '/api/admin/customers?page=1&limit=1', { role: 'ADMIN' });
    assert.equal(listing.status, 200);
    assert.equal(listing.json.data[0].full_name, 'Asha Customer');
    assert.deepEqual(listing.json.pagination, { page: 1, limit: 1, total: 2, totalPages: 2 });
    assert.equal('phone_number' in listing.json.data[0], false);
    assert.equal('passwordHash' in listing.json.data[0], false);
    assert.equal((await request(base, '/api/admin/customers?q=Bala', { role: 'ADMIN' })).json.data[0].is_active, false);
    assert.equal((await request(base, '/api/admin/customers?q=asha%40example.test', { role: 'ADMIN' })).json.data.length, 1);
    assert.equal((await request(base, '/api/admin/customers?q=9876543210', { role: 'ADMIN' })).json.data[0].email, 'asha@example.test');
    assert.deepEqual(calls.list.find((call) => call.kind === 'findMany').where, { role: 'CUSTOMER' });
  });
});

test('Customer details include saved delivery phone numbers but exclude authentication secrets', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const response = await request(base, `/api/admin/customers/${CUSTOMER}`, { role: 'ADMIN' });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.order_count, 1);
    assert.equal(response.json.data.addresses[0].phone_number, '+919876543210');
    assert.equal('passwordHash' in response.json.data, false);
    assert.equal('role' in response.json.data, true);
    assert.equal((await request(base, `/api/admin/customers/${DELIVERY}`, { role: 'ADMIN' })).status, 404);
    assert.equal((await request(base, `/api/admin/customers/${ADMIN}`, { role: 'ADMIN' })).status, 404);
    assert.equal((await request(base, '/api/admin/customers/not-a-uuid', { role: 'ADMIN' })).status, 400);
  });
});

test('Status update is CUSTOMER-scoped, records Admin attribution and no-op creates no audit', async () => {
  const { app, state, calls } = setup();
  await withServer(app, async (base) => {
    const deactivated = await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Customer requested suspension' } });
    assert.equal(deactivated.status, 200);
    assert.equal(deactivated.json.data.customer.is_active, false);
    assert.equal(deactivated.json.data.changed, true);
    assert.equal(state.statusChanges.length, 1);
    assert.equal(calls.auditCreate[0].adminUserId, ADMIN);
    assert.equal(calls.auditCreate[0].customerId, CUSTOMER);
    assert.deepEqual(calls.updateMany[0].where, { id: CUSTOMER, role: 'CUSTOMER', isActive: true });

    const noOp = await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Confirm suspended state' } });
    assert.equal(noOp.status, 200);
    assert.equal(noOp.json.data.changed, false);
    assert.equal(noOp.json.data.status_change, null);
    assert.equal(state.statusChanges.length, 1);

    const activated = await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: true, reason: 'Suspension lifted' } });
    assert.equal(activated.status, 200);
    assert.equal(state.statusChanges.length, 2);
    assert.equal(state.statusChanges[1].previousIsActive, false);
    assert.equal(state.statusChanges[1].newIsActive, true);
  });
});

test('Status API rejects privileged targets, self-deactivation, unknown fields and invalid reasons/status', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    assert.equal((await request(base, `/api/admin/customers/${ADMIN_OTHER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'No' } })).status, 404);
    assert.equal((await request(base, `/api/admin/customers/${DELIVERY}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'No' } })).status, 404);
    assert.equal((await request(base, '/api/admin/customers/66666666-6666-4666-8666-666666666666/status', { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Missing' } })).status, 404);
    assert.equal((await request(base, `/api/admin/customers/${ADMIN}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Self' } })).status, 403);
    for (const body of [
      { isActive: 'false', reason: 'bad' }, { isActive: false, reason: ' ' },
      { isActive: false }, { isActive: false, reason: 'x', role: 'ADMIN' },
      { isActive: false, reason: 'x', adminUserId: ADMIN },
    ]) assert.equal((await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body })).status, 400);
    assert.equal((await request(base, `/api/admin/customers/${CUSTOMER_INACTIVE}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: true, reason: 'reactivate' } })).status, 200);
  });
});

test('Audit failure rolls back status change and concurrent status conflict is not overwritten', async () => {
  const failing = setup({ failAudit: true });
  await withServer(failing.app, async (base) => {
    const response = await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Rollback test' } });
    assert.equal(response.status, 500);
    assert.equal(failing.state.users.find((user) => user.id === CUSTOMER).isActive, true);
    assert.equal(failing.state.statusChanges.length, 0);
    assert.doesNotMatch(JSON.stringify(response.json), /private database detail/);
  });
  const concurrent = setup({ statusConflict: true });
  await withServer(concurrent.app, async (base) => {
    const response = await request(base, `/api/admin/customers/${CUSTOMER}/status`, { role: 'ADMIN', method: 'PATCH', body: { isActive: false, reason: 'Concurrent change' } });
    assert.equal(response.status, 409);
    assert.equal(concurrent.state.users.find((user) => user.id === CUSTOMER).isActive, true);
    assert.equal(concurrent.state.statusChanges.length, 0);
  });
});

test('Customer management routes reject unauthenticated and non-Admin requests', async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    for (const [path, method, body] of [
      ['/api/admin/customers', 'GET'],
      [`/api/admin/customers/${CUSTOMER}`, 'GET'],
      [`/api/admin/customers/${CUSTOMER}/status`, 'PATCH', { isActive: false, reason: 'test' }],
    ]) {
      assert.equal((await request(base, path, { method, body })).status, 401);
      assert.equal((await request(base, path, { role: 'CUSTOMER', method, body })).status, 403);
      assert.equal((await request(base, path, { role: 'DELIVERY_PARTNER', method, body })).status, 403);
      assert.notEqual((await request(base, path, { role: 'ADMIN', method, body })).status, 403);
    }
  });
});

test('Customer listing database failures return safe errors', async () => {
  const { app } = setup({ failList: true });
  await withServer(app, async (base) => {
    const response = await request(base, '/api/admin/customers', { role: 'ADMIN' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(JSON.stringify(response.json), /private database detail/);
  });
});
