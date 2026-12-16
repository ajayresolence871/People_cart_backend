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
  const validationEnvironment = { ...process.env };
  const testDatabaseUrl = prepareTestDatabaseEnvironment(validationEnvironment);
  await assertDisposableTestDatabase(testDatabaseUrl);
  const environment = { ...process.env, DATABASE_URL_TEST: testDatabaseUrl };
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  const migrationStatus = runNode(
    [prismaCli, 'migrate', 'deploy'],
    { ...environment, DATABASE_URL: testDatabaseUrl },
  );
  process.exitCode = migrationStatus === 0
    ? runNode(
        ['--test', path.join('integration-tests', 'razorpay-create-order.js')],
        environment,
      )
    : migrationStatus;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
