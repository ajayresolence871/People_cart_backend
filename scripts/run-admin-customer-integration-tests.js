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
  const testDatabaseUrl = prepareTestDatabaseEnvironment(validationEnvironment);
  await assertDisposableTestDatabase(testDatabaseUrl);
  const integrationEnvironment = { ...process.env, DATABASE_URL_TEST: testDatabaseUrl };
  if (configuredDatabaseUrl === undefined) delete integrationEnvironment.DATABASE_URL;
  else integrationEnvironment.DATABASE_URL = configuredDatabaseUrl;

  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  const migrationStatus = runNode(
    [prismaCli, 'migrate', 'deploy'],
    { ...validationEnvironment, DATABASE_URL: testDatabaseUrl },
  );
  process.exitCode = migrationStatus === 0
    ? runNode(['--test', path.join('integration-tests', 'admin-customer-management.js')], integrationEnvironment)
    : migrationStatus;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
