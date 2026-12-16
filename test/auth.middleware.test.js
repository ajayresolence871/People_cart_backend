import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import test, { after } from 'node:test';
import {
  authorizeRoles,
  createAuthenticateUser,
} from '../src/middleware/auth.middleware.js';
import { createTestAuthentication } from '../test-support/auth.js';

const SECRET = 'auth-middleware-test-secret';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const originalSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = SECRET;

after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

function makeToken({
  userId = USER_ID,
  role = 'CUSTOMER',
  secret = SECRET,
  algorithm = 'HS256',
  expiresIn = '5m',
} = {}) {
  return jwt.sign({ role }, secret, { algorithm, subject: userId, expiresIn });
}

async function runMiddleware(middleware, token = null) {
  const req = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    user: undefined,
  };
  const result = { status: 200, body: null, nextCalled: false };
  const res = {
    status(code) {
      result.status = code;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };

  await middleware(req, res, () => {
    result.nextCalled = true;
  });
  result.user = req.user;
  return result;
}

function middlewareFor(accountLookup) {
  return createAuthenticateUser({
    user: { findUnique: accountLookup },
  });
}

test('active current accounts succeed for all supported roles and use database values', async () => {
  for (const role of ['CUSTOMER', 'ADMIN', 'DELIVERY_PARTNER']) {
    let query;
    const authenticate = middlewareFor(async (args) => {
      query = args;
      return { id: USER_ID, role, isActive: true };
    });
    const result = await runMiddleware(authenticate, makeToken({ role }));

    assert.equal(result.status, 200);
    assert.equal(result.nextCalled, true);
    assert.deepEqual(result.user, { id: USER_ID, role });
    assert.deepEqual(query, {
      where: { id: USER_ID },
      select: { id: true, role: true, isActive: true },
    });
  }
});

test('missing, malformed, expired, invalid-signature, unsupported-algorithm and invalid-sub tokens are rejected', async () => {
  let databaseCalls = 0;
  const authenticate = middlewareFor(async () => {
    databaseCalls++;
    return { id: USER_ID, role: 'CUSTOMER', isActive: true };
  });
  const invalidTokens = [
    null,
    'not.a.jwt',
    makeToken({ expiresIn: -1 }),
    makeToken({ secret: 'different-secret' }),
    makeToken({ algorithm: 'HS384' }),
    makeToken({ userId: 'not-a-user-uuid' }),
  ];

  for (const token of invalidTokens) {
    const result = await runMiddleware(authenticate, token);
    assert.equal(result.status, 401);
    assert.equal(result.nextCalled, false);
    assert.equal(result.body.success, false);
  }
  assert.equal(databaseCalls, 0);
});

test('a signed token without a subject is rejected before database access', async () => {
  let databaseCalls = 0;
  const authenticate = middlewareFor(async () => {
    databaseCalls++;
    return null;
  });
  const token = jwt.sign({ role: 'CUSTOMER' }, SECRET, { algorithm: 'HS256', expiresIn: '5m' });

  const result = await runMiddleware(authenticate, token);

  assert.equal(result.status, 401);
  assert.equal(result.nextCalled, false);
  assert.equal(databaseCalls, 0);
});

test('missing account, inactive account and changed database role are rejected', async (t) => {
  await t.test('missing account', async () => {
    const result = await runMiddleware(middlewareFor(async () => null), makeToken());
    assert.equal(result.status, 401);
    assert.equal(result.nextCalled, false);
  });

  await t.test('inactive account', async () => {
    const result = await runMiddleware(
      middlewareFor(async () => ({ id: USER_ID, role: 'CUSTOMER', isActive: false })),
      makeToken(),
    );
    assert.equal(result.status, 403);
    assert.equal(result.nextCalled, false);
    assert.equal(result.body.message, 'Your account is inactive');
  });

  await t.test('database role differs from signed token', async () => {
    const result = await runMiddleware(
      middlewareFor(async () => ({ id: USER_ID, role: 'CUSTOMER', isActive: true })),
      makeToken({ role: 'ADMIN' }),
    );
    assert.equal(result.status, 401);
    assert.equal(result.nextCalled, false);
  });
});

test('database lookup failure fails closed with generic HTTP 503', async () => {
  const authenticate = middlewareFor(async () => {
    throw new Error('database password, SQL, and connection details');
  });

  const result = await runMiddleware(authenticate, makeToken());

  assert.equal(result.status, 503);
  assert.equal(result.nextCalled, false);
  assert.deepEqual(result.body, {
    success: false,
    message: 'Authentication service is temporarily unavailable',
  });
  assert.equal(JSON.stringify(result.body).includes('database password'), false);
});

test('validated current role controls customer and admin authorization', async (t) => {
  const cases = [
    { tokenRole: 'CUSTOMER', currentRole: 'CUSTOMER', allowed: ['ADMIN'], expected: 403 },
    { tokenRole: 'ADMIN', currentRole: 'ADMIN', allowed: ['CUSTOMER'], expected: 403 },
    { tokenRole: 'DELIVERY_PARTNER', currentRole: 'DELIVERY_PARTNER', allowed: ['CUSTOMER'], expected: 403 },
  ];

  for (const item of cases) {
    await t.test(`${item.tokenRole} role is denied outside its allowed route`, async () => {
      const authenticate = middlewareFor(async () => ({
        id: USER_ID,
        role: item.currentRole,
        isActive: true,
      }));
      const result = await runMiddleware(
        (req, res, next) => authenticate(req, res, () => authorizeRoles(...item.allowed)(req, res, next)),
        makeToken({ role: item.tokenRole }),
      );

      assert.equal(result.status, item.expected);
      assert.equal(result.nextCalled, false);
    });
  }
});
