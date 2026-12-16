import 'dotenv/config';
import { Client } from 'pg';

export const DISPOSABLE_TEST_DATABASE_MARKER =
  'people-cart:disposable-test-database';

function databaseIdentity(value, variableName) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${variableName} must be a valid PostgreSQL URL.`);
  }

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname
  ) {
    throw new Error(`${variableName} must be a PostgreSQL URL with a host.`);
  }

  const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (!databaseName) {
    throw new Error(`${variableName} must include a database name.`);
  }

  return {
    identity: `postgresql://${url.hostname.toLowerCase()}:${url.port || '5432'}/${databaseName}`,
    databaseName,
  };
}

export function prepareTestDatabaseEnvironment(env = process.env) {
  const testUrl = env.DATABASE_URL_TEST;
  if (!testUrl) {
    throw new Error(
      'DATABASE_URL_TEST is required; refusing to use DATABASE_URL.',
    );
  }

  const testDatabase = databaseIdentity(testUrl, 'DATABASE_URL_TEST');
  if (!/(?:_test|-test)$/i.test(testDatabase.databaseName)) {
    throw new Error(
      'DATABASE_URL_TEST database name must end in _test or -test.',
    );
  }

  if (env.DATABASE_URL) {
    const configuredDatabase = databaseIdentity(
      env.DATABASE_URL,
      'DATABASE_URL',
    );
    if (configuredDatabase.identity === testDatabase.identity) {
      throw new Error(
        'DATABASE_URL_TEST must identify a different database than DATABASE_URL.',
      );
    }
  }

  env.DATABASE_URL = testUrl;
  return testUrl;
}

export async function assertDisposableTestDatabase(
  testUrl,
  createClient = (connectionString) =>
    new Client({ connectionString }),
) {
  const { databaseName } = databaseIdentity(
    testUrl,
    'DATABASE_URL_TEST',
  );
  if (!/(?:_test|-test)$/i.test(databaseName)) {
    throw new Error(
      'DATABASE_URL_TEST database name must end in _test or -test.',
    );
  }

  let client;
  let verificationError;
  try {
    client = createClient(testUrl);
    await client.connect();
    const result = await client.query(`
      SELECT current_database() AS database_name,
             shobj_description(oid, 'pg_database') AS database_comment
      FROM pg_database
      WHERE datname = current_database()
    `);
    const database = result.rows[0];
    if (
      result.rows.length !== 1 ||
      database.database_name !== databaseName ||
      database.database_comment !== DISPOSABLE_TEST_DATABASE_MARKER
    ) {
      verificationError = new Error(
        'DATABASE_URL_TEST must point to a database marked as disposable; refusing to run.',
      );
    }
  } catch {
    verificationError = new Error(
      'Unable to verify DATABASE_URL_TEST as a disposable test database; refusing to run.',
    );
  }

  if (client) {
    try {
      await client.end();
    } catch {
      verificationError ??= new Error(
        'Unable to close the test database verification connection.',
      );
    }
  }

  if (verificationError) throw verificationError;
}
