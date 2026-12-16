import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import prisma from '../src/config/database.js';

const SCRIPT_DIRECTORY = resolve(fileURLToPath(new URL('.', import.meta.url)));
const FLUTTER_MAIN = resolve(
  SCRIPT_DIRECTORY,
  '..',
  '..',
  'People_Cart',
  'lib',
  'main.dart',
);
const EXPECTED_SOURCE_COUNTS = { categories: 18, products: 27 };
const PAGE_SIZE = 500;
const MAX_BIGINT = 9223372036854775807n;
const MAX_INTEGER = 2147483647;

class MigrationError extends Error {}

function parseRunMode(args) {
  const allowed = new Set(['--dry-run', '--apply']);
  const unknown = args.find((arg) => !allowed.has(arg));
  if (unknown) {
    throw new MigrationError(
      `Unknown argument "${unknown}". Use --dry-run or --apply.`,
    );
  }
  if (args.includes('--dry-run') && args.includes('--apply')) {
    throw new MigrationError('Choose either --dry-run or --apply, not both.');
  }
  return args.includes('--apply') ? 'apply' : 'dry-run';
}

function configuredDartString(source, setting) {
  const initializeIndex = source.indexOf('Supabase.initialize(');
  if (initializeIndex < 0) return null;

  const initializeSource = source.slice(initializeIndex);
  const match = new RegExp(`\\b${setting}\\s*:\\s*(['"])(.*?)\\1`).exec(
    initializeSource,
  );
  return match?.[2] ?? null;
}

async function readSupabaseConfig() {
  let source;
  try {
    source = await readFile(FLUTTER_MAIN, 'utf8');
  } catch {
    throw new MigrationError(
      'Could not read the Flutter Supabase configuration file.',
    );
  }

  const urlValue = configuredDartString(source, 'url');
  const publishableKey = configuredDartString(source, 'publishableKey');
  if (!urlValue || !publishableKey) {
    throw new MigrationError(
      'The Flutter Supabase URL or publishable key is not a string literal in Supabase.initialize.',
    );
  }

  let url;
  try {
    url = new URL(urlValue);
  } catch {
    throw new MigrationError('The configured Supabase URL is invalid.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new MigrationError(
      'The configured Supabase URL must be an HTTPS project URL without embedded credentials or query data.',
    );
  }

  return { baseUrl: url.origin, publishableKey };
}

async function readSupabaseTable(config, table, columns) {
  const rows = [];
  let exactCount = null;
  let offset = 0;

  while (exactCount === null || rows.length < exactCount) {
    const url = new URL(`/rest/v1/${table}`, config.baseUrl);
    url.searchParams.set('select', columns.join(','));
    url.searchParams.set('order', 'id.asc');

    let response;
    try {
      response = await fetch(url, {
        headers: {
          apikey: config.publishableKey,
          Authorization: `Bearer ${config.publishableKey}`,
          Prefer: 'count=exact',
          Range: `${offset}-${offset + PAGE_SIZE - 1}`,
          'Range-Unit': 'items',
        },
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      const code = error?.cause?.code;
      throw new MigrationError(
        `Supabase ${table} request failed${code ? ` (${code})` : ''}; request details suppressed.`,
      );
    }

    if (!response.ok) {
      throw new MigrationError(
        `Supabase ${table} request returned HTTP ${response.status}; response details suppressed.`,
      );
    }

    const contentRange = response.headers.get('content-range') ?? '';
    const countMatch = /\/(\d+)$/.exec(contentRange);
    if (!countMatch) {
      throw new MigrationError(
        `Supabase ${table} response did not include an exact total count.`,
      );
    }

    const pageCount = Number(countMatch[1]);
    if (!Number.isSafeInteger(pageCount)) {
      throw new MigrationError(
        `Supabase ${table} returned an unsupported record count.`,
      );
    }
    if (exactCount !== null && exactCount !== pageCount) {
      throw new MigrationError(
        `Supabase ${table} record count changed while reading; rerun the dry-run.`,
      );
    }
    exactCount = pageCount;

    let page;
    try {
      page = await response.json();
    } catch {
      throw new MigrationError(
        `Supabase ${table} response was not valid JSON.`,
      );
    }
    if (!Array.isArray(page)) {
      throw new MigrationError(
        `Supabase ${table} response was not a row array.`,
      );
    }
    if (page.length > PAGE_SIZE || rows.length + page.length > exactCount) {
      throw new MigrationError(
        `Supabase ${table} returned an inconsistent page; no rows were imported.`,
      );
    }

    rows.push(...page);
    if (page.length === 0 && rows.length < exactCount) {
      throw new MigrationError(
        `Supabase ${table} returned an incomplete page; no rows were imported.`,
      );
    }
    offset = rows.length;
  }

  if (rows.length !== exactCount) {
    throw new MigrationError(
      `Supabase ${table} returned ${rows.length} of ${exactCount} rows.`,
    );
  }
  return { rows, exactCount };
}

function requireFields(row, fields, label) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    throw new MigrationError(`${label} is not an object.`);
  }
  for (const field of fields) {
    if (!Object.hasOwn(row, field)) {
      throw new MigrationError(`${label} is missing the "${field}" field.`);
    }
  }
}

function positiveBigInt(value, label) {
  let parsed;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    parsed = BigInt(value);
  } else if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    parsed = BigInt(value);
  } else {
    throw new MigrationError(`${label} must be a positive integer.`);
  }

  if (parsed <= 0n || parsed > MAX_BIGINT) {
    throw new MigrationError(`${label} is outside the supported BIGINT range.`);
  }
  return parsed;
}

function nullableText(value, label) {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new MigrationError(`${label} must be text or null.`);
  }
  return value;
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MigrationError(`${label} must be a non-empty string.`);
  }
  return value;
}

function normalizePrice(value, label = 'price') {
  let text = value;
  if (typeof text === 'number') {
    if (!Number.isFinite(text)) {
      throw new MigrationError(`${label} must be a finite decimal.`);
    }
    text = String(text);
  }
  if (typeof text !== 'string') {
    throw new MigrationError(`${label} must be a decimal value.`);
  }

  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new MigrationError(`${label} must be a non-negative decimal.`);
  }

  const integerPart = match[1];
  const fraction = match[2] ?? '';
  if (integerPart.length > 8 || fraction.length > 2) {
    throw new MigrationError(
      `${label} does not fit the backend Decimal(10,2) field.`,
    );
  }
  if (BigInt(integerPart) === 0n && !/[1-9]/.test(fraction)) {
    throw new MigrationError(`${label} must be greater than zero.`);
  }
  return `${integerPart}.${fraction.padEnd(2, '0')}`;
}

function timestampToEpochMicros(value, label = 'created_at') {
  if (typeof value !== 'string') {
    throw new MigrationError(`${label} must be a timestamp string.`);
  }
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!match) {
    throw new MigrationError(
      `${label} must be an ISO timestamp with an explicit timezone and at most six fractional digits.`,
    );
  }

  const epochMilliseconds = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(epochMilliseconds)) {
    throw new MigrationError(`${label} is not a valid timestamp.`);
  }
  const fractionalMicros = BigInt((match[2] ?? '').padEnd(6, '0'));
  return BigInt(epochMilliseconds) * 1000n + fractionalMicros;
}

function normalizedName(name) {
  return name.trim().toLowerCase();
}

function validateSourceRows(categories, products, expectedCounts = EXPECTED_SOURCE_COUNTS) {
  if (!Array.isArray(categories) || !Array.isArray(products)) {
    throw new MigrationError('Supabase catalogue responses must be arrays.');
  }
  if (
    categories.length !== expectedCounts.categories ||
    products.length !== expectedCounts.products
  ) {
    throw new MigrationError(
      `Expected ${expectedCounts.categories} categories and ${expectedCounts.products} products; received ${categories.length} and ${products.length}.`,
    );
  }

  const categoryIds = new Set();
  const categoryNames = new Set();
  const preparedCategories = categories.map((row, index) => {
    const label = `Category row ${index + 1}`;
    requireFields(
      row,
      ['id', 'name', 'image_url', 'created_at', 'is_active'],
      label,
    );

    const id = positiveBigInt(row.id, `${label} id`);
    const name = requiredText(row.name, `${label} name`);
    const normalized = normalizedName(name);
    if (categoryIds.has(id.toString())) {
      throw new MigrationError(`Duplicate category ID ${id}.`);
    }
    if (categoryNames.has(normalized)) {
      throw new MigrationError(
        `Duplicate normalized category name "${name}".`,
      );
    }
    categoryIds.add(id.toString());
    categoryNames.add(normalized);

    if (typeof row.is_active !== 'boolean') {
      throw new MigrationError(`${label} is_active must be boolean.`);
    }
    return {
      id,
      name,
      imageUrl: nullableText(row.image_url, `${label} image_url`),
      createdAt: row.created_at,
      createdAtMicros: timestampToEpochMicros(
        row.created_at,
        `${label} created_at`,
      ),
      isActive: row.is_active,
    };
  });

  const productIds = new Set();
  const preparedProducts = products.map((row, index) => {
    const label = `Product row ${index + 1}`;
    requireFields(
      row,
      [
        'id',
        'name',
        'description',
        'price',
        'image_url',
        'category_id',
        'stock_quantity',
        'is_available',
        'created_at',
      ],
      label,
    );

    const id = positiveBigInt(row.id, `${label} id`);
    if (productIds.has(id.toString())) {
      throw new MigrationError(`Duplicate product ID ${id}.`);
    }
    productIds.add(id.toString());

    const categoryId =
      row.category_id === null
        ? null
        : positiveBigInt(row.category_id, `${label} category_id`);
    if (categoryId !== null && !categoryIds.has(categoryId.toString())) {
      throw new MigrationError(
        `Product ${id} references missing category ${categoryId}.`,
      );
    }

    if (
      !Number.isInteger(row.stock_quantity) ||
      row.stock_quantity < 0 ||
      row.stock_quantity > MAX_INTEGER
    ) {
      throw new MigrationError(
        `${label} stock_quantity must fit a non-negative PostgreSQL integer.`,
      );
    }
    if (typeof row.is_available !== 'boolean') {
      throw new MigrationError(`${label} is_available must be boolean.`);
    }

    return {
      id,
      name: requiredText(row.name, `${label} name`),
      description: nullableText(row.description, `${label} description`),
      price: normalizePrice(row.price, `${label} price`),
      imageUrl: nullableText(row.image_url, `${label} image_url`),
      categoryId,
      stockQuantity: row.stock_quantity,
      isAvailable: row.is_available,
      createdAt: row.created_at,
      createdAtMicros: timestampToEpochMicros(
        row.created_at,
        `${label} created_at`,
      ),
    };
  });

  return { categories: preparedCategories, products: preparedProducts };
}

async function readTarget(database) {
  const [
    categories,
    products,
    categoryTimes,
    productTimes,
  ] = await Promise.all([
    database.category.findMany(),
    database.product.findMany(),
    database.$queryRaw`
      SELECT id, (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint AS "createdAtMicros"
      FROM public.categories
    `,
    database.$queryRaw`
      SELECT id, (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint AS "createdAtMicros"
      FROM public.products
    `,
  ]);

  function attachMicros(rows, timeRows) {
    const byId = new Map(
      timeRows.map((row) => [row.id.toString(), BigInt(row.createdAtMicros)]),
    );
    return rows.map((row) => {
      const createdAtMicros = byId.get(row.id.toString());
      if (createdAtMicros === undefined) {
        throw new MigrationError(
          `Could not read the exact created_at value for target ID ${row.id}.`,
        );
      }
      return { ...row, createdAtMicros };
    });
  }

  return {
    categories: attachMicros(categories, categoryTimes),
    products: attachMicros(products, productTimes),
  };
}

function sameCategory(existing, source) {
  return (
    existing.name === source.name &&
    existing.imageUrl === source.imageUrl &&
    existing.isActive === source.isActive &&
    existing.createdAtMicros === source.createdAtMicros
  );
}

function sameProduct(existing, source) {
  return (
    existing.name === source.name &&
    existing.description === source.description &&
    existing.price.toFixed(2) === source.price &&
    existing.imageUrl === source.imageUrl &&
    existing.categoryId === source.categoryId &&
    existing.stockQuantity === source.stockQuantity &&
    existing.isAvailable === source.isAvailable &&
    existing.createdAtMicros === source.createdAtMicros
  );
}

function buildPlan(source, target) {
  const targetCategoriesById = new Map(
    target.categories.map((row) => [row.id.toString(), row]),
  );
  const targetCategoriesByName = new Map();
  for (const row of target.categories) {
    const key = normalizedName(row.name);
    const matches = targetCategoriesByName.get(key) ?? [];
    matches.push(row);
    targetCategoriesByName.set(key, matches);
  }

  const plan = {
    sourceCategoryCount: source.categories.length,
    sourceProductCount: source.products.length,
    targetCategoryCount: target.categories.length,
    targetProductCount: target.products.length,
    categoriesToInsert: [],
    categoriesAlreadyIdentical: [],
    productsToInsert: [],
    productsAlreadyIdentical: [],
    conflicts: [],
  };

  for (const sourceRow of source.categories) {
    const existing = targetCategoriesById.get(sourceRow.id.toString());
    const nameConflict = (targetCategoriesByName.get(
      normalizedName(sourceRow.name),
    ) ?? []).find((row) => row.id !== sourceRow.id);
    if (existing) {
      if (!sameCategory(existing, sourceRow)) {
        plan.conflicts.push({
          type: 'category',
          id: sourceRow.id.toString(),
          name: sourceRow.name,
          reason: 'Target contains this ID with different field values.',
        });
      } else if (nameConflict) {
        plan.conflicts.push({
          type: 'category',
          id: sourceRow.id.toString(),
          name: sourceRow.name,
          reason: `Target category ID ${nameConflict.id} already uses this normalized name.`,
        });
      } else {
        plan.categoriesAlreadyIdentical.push(sourceRow);
      }
      continue;
    }

    if (nameConflict) {
      plan.conflicts.push({
        type: 'category',
        id: sourceRow.id.toString(),
        name: sourceRow.name,
        reason: `Target category ID ${nameConflict.id} already uses this normalized name.`,
      });
      continue;
    }
    plan.categoriesToInsert.push(sourceRow);
  }

  const targetProductsById = new Map(
    target.products.map((row) => [row.id.toString(), row]),
  );
  for (const sourceRow of source.products) {
    const existing = targetProductsById.get(sourceRow.id.toString());
    if (!existing) {
      plan.productsToInsert.push(sourceRow);
    } else if (sameProduct(existing, sourceRow)) {
      plan.productsAlreadyIdentical.push(sourceRow);
    } else {
      plan.conflicts.push({
        type: 'product',
        id: sourceRow.id.toString(),
        name: sourceRow.name,
        reason: 'Target contains this ID with different field values.',
      });
    }
  }

  return plan;
}

function sourceFingerprint(source) {
  const byId = (left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  return JSON.stringify({
    categories: [...source.categories]
      .sort(byId)
      .map((row) => ({
        id: row.id.toString(),
        name: row.name,
        imageUrl: row.imageUrl,
        createdAtMicros: row.createdAtMicros.toString(),
        isActive: row.isActive,
      })),
    products: [...source.products]
      .sort(byId)
      .map((row) => ({
        id: row.id.toString(),
        name: row.name,
        description: row.description,
        price: row.price,
        imageUrl: row.imageUrl,
        categoryId: row.categoryId?.toString() ?? null,
        stockQuantity: row.stockQuantity,
        isAvailable: row.isAvailable,
        createdAtMicros: row.createdAtMicros.toString(),
      })),
  });
}

function assertSourceUnchanged(
  initialSource,
  revalidatedSource,
  expectedCounts = EXPECTED_SOURCE_COUNTS,
) {
  if (
    revalidatedSource.categories.length !== expectedCounts.categories ||
    revalidatedSource.products.length !== expectedCounts.products
  ) {
    throw new MigrationError(
      'Supabase catalogue counts changed since preflight. Run a new dry-run; no writes were performed.',
    );
  }
  if (sourceFingerprint(initialSource) !== sourceFingerprint(revalidatedSource)) {
    throw new MigrationError(
      'Supabase catalogue data changed since preflight. Run a new dry-run; no writes were performed.',
    );
  }
}

function printPlan(plan, mode) {
  console.log(`Mode: ${mode === 'apply' ? 'APPLY (explicitly requested)' : 'DRY RUN (no writes)'}`);
  console.log(
    `Source counts: ${plan.sourceCategoryCount} categories, ${plan.sourceProductCount} products.`,
  );
  console.log(
    `Target before migration: ${plan.targetCategoryCount} categories, ${plan.targetProductCount} products.`,
  );
  console.log(
    `Categories: ${plan.categoriesToInsert.length} to insert, ${plan.categoriesAlreadyIdentical.length} already identical.`,
  );
  console.log(
    `Products: ${plan.productsToInsert.length} to insert, ${plan.productsAlreadyIdentical.length} already identical.`,
  );
  console.log(`Conflicts: ${plan.conflicts.length}.`);

  if (plan.categoriesToInsert.length > 0) {
    console.log('Categories to insert:');
    for (const row of plan.categoriesToInsert) {
      console.log(`  ${row.id} | ${row.name}`);
    }
  }
  if (plan.productsToInsert.length > 0) {
    console.log('Products to insert (ID | name | category ID | price | stock | available):');
    for (const row of plan.productsToInsert) {
      console.log(
        `  ${row.id} | ${row.name} | ${row.categoryId ?? 'null'} | ${row.price} | ${row.stockQuantity} | ${row.isAvailable}`,
      );
    }
  }
  if (plan.categoriesAlreadyIdentical.length > 0) {
    console.log(
      `Identical category IDs: ${plan.categoriesAlreadyIdentical.map((row) => row.id).join(', ')}`,
    );
  }
  if (plan.productsAlreadyIdentical.length > 0) {
    console.log(
      `Identical product IDs: ${plan.productsAlreadyIdentical.map((row) => row.id).join(', ')}`,
    );
  }
  if (plan.conflicts.length > 0) {
    console.log('Conflicts:');
    for (const conflict of plan.conflicts) {
      console.log(
        `  ${conflict.type} ${conflict.id} | ${conflict.name} | ${conflict.reason}`,
      );
    }
  }
}

async function insertCategory(transaction, row) {
  await transaction.$executeRaw`
    INSERT INTO public.categories
      (id, name, image_url, created_at, is_active)
    VALUES (
      ${row.id},
      ${row.name},
      ${row.imageUrl}::text,
      ${row.createdAt}::timestamptz,
      ${row.isActive}
    )
  `;
}

async function insertProduct(transaction, row) {
  await transaction.$executeRaw`
    INSERT INTO public.products
      (id, name, description, price, image_url, category_id,
       stock_quantity, is_available, created_at)
    VALUES (
      ${row.id},
      ${row.name},
      ${row.description}::text,
      ${row.price}::numeric,
      ${row.imageUrl}::text,
      ${row.categoryId}::bigint,
      ${row.stockQuantity},
      ${row.isAvailable},
      ${row.createdAt}::timestamptz
    )
  `;
}

async function synchronizeSequence(transaction, table, log = console.info) {
  if (table !== 'categories' && table !== 'products') {
    throw new MigrationError(
      'Sequence synchronization received an unsupported table.',
    );
  }
  const tableName = table;
  const sequenceRows =
    tableName === 'categories'
      ? await transaction.$queryRaw`
          SELECT pg_get_serial_sequence('public.categories', 'id') AS sequence_name
        `
      : await transaction.$queryRaw`
          SELECT pg_get_serial_sequence('public.products', 'id') AS sequence_name
        `;
  const sequenceName = sequenceRows[0]?.sequence_name;
  if (!sequenceName) {
    log(
      `Sequence sync skipped: public.${tableName}.id has no owned PostgreSQL sequence.`,
    );
    return false;
  }

  if (tableName === 'categories') {
    await transaction.$queryRaw`
      SELECT setval(
        ${sequenceName}::regclass,
        GREATEST(
          COALESCE((SELECT MAX(id) FROM public.categories), 1),
          nextval(${sequenceName}::regclass)
        ),
        true
      )
    `;
  } else {
    await transaction.$queryRaw`
      SELECT setval(
        ${sequenceName}::regclass,
        GREATEST(
          COALESCE((SELECT MAX(id) FROM public.products), 1),
          nextval(${sequenceName}::regclass)
        ),
        true
      )
    `;
  }
  return true;
}

async function readSource() {
  const config = await readSupabaseConfig();
  const categoryResult = await readSupabaseTable(config, 'categories', [
    'id',
    'name',
    'image_url',
    'created_at',
    'is_active',
  ]);
  const productResult = await readSupabaseTable(config, 'products', [
    'id',
    'name',
    'description',
    'price',
    'image_url',
    'category_id',
    'stock_quantity',
    'is_available',
    'created_at',
  ]);

  console.log(
    `Supabase records retrieved: ${categoryResult.exactCount} categories, ${productResult.exactCount} products.`,
  );
  return validateSourceRows(categoryResult.rows, productResult.rows);
}

async function applyPlan(initialSource) {
  const source = await readSource();
  assertSourceUnchanged(initialSource, source);

  return prisma.$transaction(
    async (transaction) => {
      const target = await readTarget(transaction);
      const plan = buildPlan(source, target);
      printPlan(plan, 'apply');
      if (plan.conflicts.length > 0) {
        throw new MigrationError(
          'Conflicts detected; the transaction will be rolled back.',
        );
      }

      for (const category of plan.categoriesToInsert) {
        await insertCategory(transaction, category);
      }
      for (const product of plan.productsToInsert) {
        await insertProduct(transaction, product);
      }

      if (
        plan.categoriesToInsert.length > 0 ||
        plan.productsToInsert.length > 0
      ) {
        await synchronizeSequence(transaction, 'categories');
        await synchronizeSequence(transaction, 'products');
      }

      const verified = buildPlan(source, await readTarget(transaction));
      if (
        verified.conflicts.length > 0 ||
        verified.categoriesToInsert.length > 0 ||
        verified.productsToInsert.length > 0
      ) {
        throw new MigrationError(
          'Post-insert verification failed; the transaction will be rolled back.',
        );
      }
      return plan;
    },
    {
      isolationLevel: 'Serializable',
      maxWait: 10000,
      timeout: 120000,
    },
  );
}

async function main(args = process.argv.slice(2)) {
  const mode = parseRunMode(args);
  const source = await readSource();
  const target = await readTarget(prisma);
  const plan = buildPlan(source, target);
  printPlan(plan, mode);

  if (plan.conflicts.length > 0) {
    throw new MigrationError(
      'Conflicts detected. No writes were performed.',
    );
  }

  if (mode === 'dry-run') {
    console.log('Dry-run complete. No database writes were performed.');
    return;
  }

  await applyPlan(source);
  console.log(
    `Migration committed: ${plan.categoriesToInsert.length} categories and ${plan.productsToInsert.length} products inserted; ${plan.categoriesAlreadyIdentical.length} categories and ${plan.productsAlreadyIdentical.length} products already existed.`,
  );
}

function safeFailureMessage(error) {
  if (error instanceof MigrationError) return error.message;
  const code = error?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,15}$/.test(code)) {
    return `Unexpected backend error (${code}); details suppressed.`;
  }
  return 'Unexpected migration error; details suppressed.';
}

export {
  assertSourceUnchanged,
  buildPlan,
  normalizePrice,
  parseRunMode,
  sourceFingerprint,
  synchronizeSequence,
  timestampToEpochMicros,
  validateSourceRows,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .catch((error) => {
      console.error(`Migration stopped: ${safeFailureMessage(error)}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
