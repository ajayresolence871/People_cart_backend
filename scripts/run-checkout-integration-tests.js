import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from './integration-database.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

function runNode(args, env) {
  const result = spawnSync(process.execPath, args, {
    cwd: projectRoot,
    env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

try {
  const configuredDatabaseUrl = process.env.DATABASE_URL;
  const validationEnvironment = { ...process.env };
  const testDatabaseUrl =
    prepareTestDatabaseEnvironment(validationEnvironment);
  await assertDisposableTestDatabase(testDatabaseUrl);
  const baseEnvironment = {
    ...process.env,
    DATABASE_URL_TEST: testDatabaseUrl,
  };
  const require = createRequire(import.meta.url);
  const prismaCli = require.resolve('prisma/build/index.js');

  const migrationStatus = runNode(
    [prismaCli, 'migrate', 'deploy'],
    { ...baseEnvironment, DATABASE_URL: testDatabaseUrl },
  );
  if (migrationStatus !== 0) process.exitCode = migrationStatus;
  else {
    const integrationEnvironment = { ...baseEnvironment };
    if (configuredDatabaseUrl === undefined) {
      delete integrationEnvironment.DATABASE_URL;
    } else {
      integrationEnvironment.DATABASE_URL = configuredDatabaseUrl;
    }
    process.exitCode = runNode(
      [
        '--test',
        path.join('integration-tests', 'order-checkout.js'),
        path.join('integration-tests', 'group-order.js'),
      ],
      integrationEnvironment,
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
