import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDisposableTestDatabase,
  DISPOSABLE_TEST_DATABASE_MARKER,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

test('test database guard requires DATABASE_URL_TEST', () => {
  assert.throws(
    () => prepareTestDatabaseEnvironment({}),
    /DATABASE_URL_TEST is required/,
  );
});

test('test database guard requires a PostgreSQL test database name', () => {
  assert.throws(
    () =>
      prepareTestDatabaseEnvironment({
        DATABASE_URL_TEST: 'mysql://localhost/people_cart_test',
      }),
    /must be a PostgreSQL URL/,
  );
  assert.throws(
    () =>
      prepareTestDatabaseEnvironment({
        DATABASE_URL_TEST: 'postgresql://localhost/people_cart',
      }),
    /must end in _test or -test/,
  );
});

test('test database guard rejects the configured database even with different credentials', () => {
  assert.throws(
    () =>
      prepareTestDatabaseEnvironment({
        DATABASE_URL: 'postgres://localhost:5432/people_cart_test',
        DATABASE_URL_TEST: 'postgresql://localhost:5432/people_cart_test',
      }),
    /different database than DATABASE_URL/,
  );
});

test('test database guard selects the dedicated URL for Prisma', () => {
  const env = {
    DATABASE_URL: 'postgresql://localhost/people_cart_dev',
    DATABASE_URL_TEST: 'postgresql://localhost:5432/people_cart_test',
  };

  prepareTestDatabaseEnvironment(env);

  assert.equal(env.DATABASE_URL, env.DATABASE_URL_TEST);
});

test('disposable database verifier requires the matching database comment', async () => {
  let closed = false;
  const testUrl = 'postgresql://localhost:5432/people_cart_test';

  await assertDisposableTestDatabase(testUrl, () => ({
    async connect() {},
    async query(sql) {
      assert.match(sql, /shobj_description/);
      return {
        rows: [
          {
            database_name: 'people_cart_test',
            database_comment: DISPOSABLE_TEST_DATABASE_MARKER,
          },
        ],
      };
    },
    async end() {
      closed = true;
    },
  }));
  assert.equal(closed, true);
});

test('disposable database verifier rejects an unmarked database and closes the client', async () => {
  let closed = false;
  await assert.rejects(
    assertDisposableTestDatabase(
      'postgresql://localhost:5432/people_cart_test',
      () => ({
        async connect() {},
        async query() {
          return {
            rows: [
              {
                database_name: 'people_cart_test',
                database_comment: null,
              },
            ],
          };
        },
        async end() {
          closed = true;
        },
      }),
    ),
    /marked as disposable/,
  );
  assert.equal(closed, true);
});
