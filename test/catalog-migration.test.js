import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertSourceUnchanged,
  buildPlan,
  normalizePrice,
  parseRunMode,
  synchronizeSequence,
  timestampToEpochMicros,
  validateSourceRows,
} from '../scripts/migrate-catalog-from-supabase.js';

function sourceRows(overrides = {}) {
  return {
    categories: [
      {
        id: 1,
        name: 'Dairy',
        image_url: 'https://example.test/category.png',
        created_at: '2026-11-06T05:56:08.592942+00:00',
        is_active: true,
      },
    ],
    products: [
      {
        id: 2,
        name: 'Milk',
        description: null,
        price: 42.5,
        image_url: 'https://example.test/milk.png',
        category_id: 1,
        stock_quantity: 8,
        is_available: true,
        created_at: '2026-11-06T05:56:08.592942+00:00',
      },
    ],
    ...overrides,
  };
}

test('migration defaults to dry-run and rejects ambiguous modes', () => {
  assert.equal(parseRunMode([]), 'dry-run');
  assert.equal(parseRunMode(['--dry-run']), 'dry-run');
  assert.equal(parseRunMode(['--apply']), 'apply');
  assert.throws(() => parseRunMode(['--dry-run', '--apply']));
  assert.throws(() => parseRunMode(['--delete']));
});

test('price validation formats decimals without rounding', () => {
  assert.equal(normalizePrice(42.5), '42.50');
  assert.equal(normalizePrice('989.00'), '989.00');
  assert.throws(() => normalizePrice('42.501'));
  assert.throws(() => normalizePrice('100000000.00'));
  assert.throws(() => normalizePrice('0.00'));
});

test('timestamp conversion retains Supabase microseconds', () => {
  const timestamp = '2026-11-06T05:56:08.592942+00:00';
  assert.equal(
    timestampToEpochMicros(timestamp),
    BigInt(Date.parse('2026-11-06T05:56:08+00:00')) * 1000n + 592942n,
  );
});

test('source validation preserves IDs, category links, and exact timestamps', () => {
  const rows = sourceRows();
  const validated = validateSourceRows(rows.categories, rows.products, {
    categories: 1,
    products: 1,
  });

  assert.equal(validated.categories[0].id, 1n);
  assert.equal(validated.products[0].id, 2n);
  assert.equal(validated.products[0].categoryId, 1n);
  assert.equal(validated.products[0].price, '42.50');
  assert.equal(
    validated.products[0].createdAt,
    rows.products[0].created_at,
  );
});

test('source revalidation rejects changed data and accepts an identical snapshot', () => {
  const initialRows = sourceRows();
  const initial = validateSourceRows(
    initialRows.categories,
    initialRows.products,
    { categories: 1, products: 1 },
  );
  const unchanged = validateSourceRows(
    structuredClone(initialRows).categories,
    structuredClone(initialRows).products,
    { categories: 1, products: 1 },
  );
  assert.doesNotThrow(() =>
    assertSourceUnchanged(initial, unchanged, { categories: 1, products: 1 }),
  );

  const changedRows = sourceRows();
  changedRows.products[0].stock_quantity++;
  const changed = validateSourceRows(
    changedRows.categories,
    changedRows.products,
    { categories: 1, products: 1 },
  );
  assert.throws(
    () =>
      assertSourceUnchanged(initial, changed, {
        categories: 1,
        products: 1,
      }),
    /changed since preflight/,
  );
});

test('source validation rejects invalid relationships and duplicate normalized categories', () => {
  const orphaned = sourceRows();
  orphaned.products[0].category_id = 9;
  assert.throws(() =>
    validateSourceRows(orphaned.categories, orphaned.products, {
      categories: 1,
      products: 1,
    }),
  );

  const duplicateNames = sourceRows({
    categories: [
      ...sourceRows().categories,
      {
        ...sourceRows().categories[0],
        id: 3,
        name: ' dairy ',
      },
    ],
  });
  assert.throws(() =>
    validateSourceRows(duplicateNames.categories, duplicateNames.products, {
      categories: 2,
      products: 1,
    }),
  );
});

test('migration plan skips identical rows and blocks normalized target-name conflicts', () => {
  const rows = sourceRows();
  const source = validateSourceRows(rows.categories, rows.products, {
    categories: 1,
    products: 1,
  });
  const identicalTarget = {
    categories: [
      {
        id: 1n,
        name: 'Dairy',
        imageUrl: 'https://example.test/category.png',
        isActive: true,
        createdAtMicros: source.categories[0].createdAtMicros,
      },
    ],
    products: [],
  };
  const identicalPlan = buildPlan(source, identicalTarget);
  assert.equal(identicalPlan.categoriesAlreadyIdentical.length, 1);
  assert.equal(identicalPlan.conflicts.length, 0);

  const conflictingTarget = {
    ...identicalTarget,
    categories: [
      ...identicalTarget.categories,
      {
        id: 3n,
        name: ' dairy ',
        imageUrl: null,
        isActive: true,
        createdAtMicros: source.categories[0].createdAtMicros,
      },
    ],
  };
  const conflictingPlan = buildPlan(source, conflictingTarget);
  assert.equal(conflictingPlan.categoriesAlreadyIdentical.length, 0);
  assert.equal(conflictingPlan.conflicts.length, 1);
});

test('sequence synchronization skips plain BIGINT columns without aborting', async () => {
  const messages = [];
  const transaction = {
    async $queryRaw() {
      return [{ sequence_name: null }];
    },
  };

  const synchronized = await synchronizeSequence(
    transaction,
    'categories',
    (message) => messages.push(message),
  );

  assert.equal(synchronized, false);
  assert.deepEqual(messages, [
    'Sequence sync skipped: public.categories.id has no owned PostgreSQL sequence.',
  ]);
});

test('sequence synchronization advances from a non-lowered sequence value', async () => {
  const statements = [];
  const transaction = {
    async $queryRaw(strings) {
      const statement = strings.join('?');
      statements.push(statement);
      return statements.length === 1
        ? [{ sequence_name: 'public.categories_id_seq' }]
        : [];
    },
  };

  const synchronized = await synchronizeSequence(
    transaction,
    'categories',
    () => {},
  );

  assert.equal(synchronized, true);
  assert.match(statements[1], /GREATEST/);
  assert.match(statements[1], /MAX\(id\)/);
  assert.match(statements[1], /nextval/);
});
