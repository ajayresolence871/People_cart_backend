import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import test from 'node:test';
import { createRoleAccount } from '../scripts/seed-roles.js';

const PASSWORD = 'configured-strong-test-password';
const EXISTING_HASH = '$2a$12$existing.hash.value.not.a.real.credential';

function mockDatabase(existingUser = null) {
  let user = existingUser ? { ...existingUser } : null;
  const calls = { create: [], updateMany: [] };
  const database = {
    user: {
      async findUnique() {
        return user ? { id: user.id, email: user.email, role: user.role, isActive: user.isActive } : null;
      },
      async create({ data }) {
        calls.create.push(data);
        user = { id: 'created-user-id', ...data };
        return user;
      },
      async updateMany({ where, data }) {
        calls.updateMany.push({ where, data });
        if (
          user && user.id === where.id && user.role === where.role &&
          user.isActive === where.isActive
        ) {
          Object.assign(user, data);
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
  };
  return {
    database,
    calls,
    get user() { return user ? { ...user } : null; },
  };
}

function loggerSpy() {
  const messages = [];
  return { messages, logger: { log: (...args) => messages.push(args.join(' ')) } };
}

test('creates a new Admin account with a bcrypt password hash and active status', async () => {
  const mock = mockDatabase();
  const spy = loggerSpy();

  await createRoleAccount({
    database: mock.database,
    logger: spy.logger,
    fullName: 'Admin Test',
    email: 'admin.seed.test@example.test',
    password: PASSWORD,
    role: 'ADMIN',
  });

  assert.equal(mock.user.role, 'ADMIN');
  assert.equal(mock.user.isActive, true);
  assert.notEqual(mock.user.passwordHash, PASSWORD);
  assert.equal(await bcrypt.compare(PASSWORD, mock.user.passwordHash), true);
  assert.deepEqual(mock.calls.updateMany, []);
  assert.equal(spy.messages.join('\n').includes(PASSWORD), false);
  assert.equal(spy.messages.join('\n').includes(mock.user.passwordHash), false);
});

test('creates a new Delivery Partner account with a bcrypt password hash and active status', async () => {
  const mock = mockDatabase();

  await createRoleAccount({
    database: mock.database,
    logger: loggerSpy().logger,
    fullName: 'Partner Test',
    email: 'partner.seed.test@example.test',
    password: PASSWORD,
    role: 'DELIVERY_PARTNER',
  });

  assert.equal(mock.user.role, 'DELIVERY_PARTNER');
  assert.equal(mock.user.isActive, true);
  assert.equal(await bcrypt.compare(PASSWORD, mock.user.passwordHash), true);
});

test('updates the password for an existing active same-role account without changing its active status', async () => {
  const mock = mockDatabase({
    id: 'active-admin-id',
    email: 'admin.seed.test@example.test',
    role: 'ADMIN',
    isActive: true,
    fullName: 'Old Admin Name',
    passwordHash: EXISTING_HASH,
  });

  await createRoleAccount({
    database: mock.database,
    logger: loggerSpy().logger,
    fullName: 'Updated Admin Name',
    email: 'admin.seed.test@example.test',
    password: PASSWORD,
    role: 'ADMIN',
  });

  assert.equal(mock.user.fullName, 'Updated Admin Name');
  assert.equal(mock.user.role, 'ADMIN');
  assert.equal(mock.user.isActive, true);
  assert.notEqual(mock.user.passwordHash, EXISTING_HASH);
  assert.equal(await bcrypt.compare(PASSWORD, mock.user.passwordHash), true);
  assert.deepEqual(mock.calls.updateMany[0].where, {
    id: 'active-admin-id',
    role: 'ADMIN',
    isActive: true,
  });
  assert.equal(Object.hasOwn(mock.calls.updateMany[0].data, 'isActive'), false);
});

test('refuses an inactive same-role account without reactivating or updating it', async () => {
  const mock = mockDatabase({
    id: 'disabled-admin-id',
    email: 'disabled-admin@example.test',
    role: 'ADMIN',
    isActive: false,
    fullName: 'Disabled Admin',
    passwordHash: EXISTING_HASH,
  });
  const spy = loggerSpy();

  await assert.rejects(
    createRoleAccount({
      database: mock.database,
      logger: spy.logger,
      fullName: 'Disabled Admin',
      email: 'disabled-admin@example.test',
      password: PASSWORD,
      role: 'ADMIN',
    }),
    /inactive.*authorized operator must explicitly reactivate/i,
  );

  assert.equal(mock.user.isActive, false);
  assert.equal(mock.user.passwordHash, EXISTING_HASH);
  assert.deepEqual(mock.calls.updateMany, []);
  assert.deepEqual(mock.calls.create, []);
  assert.deepEqual(spy.messages, []);
});

test('refuses to modify an existing account with a different role', async () => {
  const original = {
    id: 'customer-account-id',
    email: 'customer@example.test',
    role: 'CUSTOMER',
    isActive: true,
    fullName: 'Customer',
    passwordHash: EXISTING_HASH,
  };
  const mock = mockDatabase(original);

  let error;
  try {
    await createRoleAccount({
      database: mock.database,
      logger: loggerSpy().logger,
      fullName: 'Should Not Change',
      email: original.email,
      password: PASSWORD,
      role: 'ADMIN',
    });
  } catch (caught) {
    error = caught;
  }

  assert.match(error.message, /already belongs to a CUSTOMER account.*Refusing to change its role/i);
  assert.equal(error.message.includes(PASSWORD), false);
  assert.equal(error.message.includes(EXISTING_HASH), false);
  assert.deepEqual(mock.user, original);
  assert.deepEqual(mock.calls.updateMany, []);
  assert.deepEqual(mock.calls.create, []);
});

test('inactive-account refusal messages never contain password or password hash', async () => {
  const mock = mockDatabase({
    id: 'disabled-partner-id',
    email: 'disabled-partner@example.test',
    role: 'DELIVERY_PARTNER',
    isActive: false,
    fullName: 'Disabled Partner',
    passwordHash: EXISTING_HASH,
  });
  let errorMessage = '';

  try {
    await createRoleAccount({
      database: mock.database,
      logger: loggerSpy().logger,
      fullName: 'Disabled Partner',
      email: 'disabled-partner@example.test',
      password: PASSWORD,
      role: 'DELIVERY_PARTNER',
    });
  } catch (error) {
    errorMessage = error.message;
  }

  assert.match(errorMessage, /inactive/i);
  assert.equal(errorMessage.includes(PASSWORD), false);
  assert.equal(errorMessage.includes(EXISTING_HASH), false);
});
