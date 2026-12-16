import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogController } from '../src/modules/catalog/catalog.controller.js';

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function sampleProduct(overrides = {}) {
  return {
    id: 12n,
    name: 'Fresh Milk',
    description: 'One litre',
    price: '42.50',
    imageUrl: 'https://example.test/milk.png',
    categoryId: 3n,
    stockQuantity: 9,
    isAvailable: true,
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    ...overrides,
  };
}

test('GET products applies active, category, search, and pagination filters', async () => {
  let countArgs;
  let findManyArgs;
  const controller = createCatalogController({
    product: {
      async count(args) {
        countArgs = args;
        return 21;
      },
      async findMany(args) {
        findManyArgs = args;
        return [sampleProduct()];
      },
    },
  });
  const res = responseRecorder();

  await controller.listProducts(
    {
      query: {
        page: '2',
        limit: '10',
        categoryId: '3',
        q: 'milk',
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(countArgs.where, {
    isAvailable: true,
    categoryId: 3n,
    name: { contains: 'milk', mode: 'insensitive' },
  });
  assert.deepEqual(findManyArgs, {
    where: countArgs.where,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    skip: 10,
    take: 10,
  });
  assert.equal(res.body.data[0].id, '12');
  assert.equal(res.body.data[0].price, 42.5);
  assert.equal(res.body.data[0].category_id, '3');
  assert.deepEqual(res.body.pagination, {
    page: 2,
    limit: 10,
    total: 21,
    totalPages: 3,
  });
});

test('GET products returns a consistent empty result and default pagination', async () => {
  const controller = createCatalogController({
    product: {
      async count() {
        return 0;
      },
      async findMany() {
        return [];
      },
    },
  });
  const res = responseRecorder();

  await controller.listProducts({ query: {} }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    data: [],
    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
  });
});

test('GET products rejects invalid pagination, category IDs, and oversized search', async () => {
  let databaseCalls = 0;
  const controller = createCatalogController({
    product: {
      async count() {
        databaseCalls++;
        return 0;
      },
      async findMany() {
        databaseCalls++;
        return [];
      },
    },
  });

  for (const query of [
    { page: '0' },
    { limit: '101' },
    { categoryId: '1.2' },
    { q: 'x'.repeat(101) },
  ]) {
    const res = responseRecorder();
    await controller.listProducts({ query }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  }
  assert.equal(databaseCalls, 0);
});

test('GET product by ID validates IDs, returns 404 when missing, and serializes found products', async () => {
  const requestedIds = [];
  const controller = createCatalogController({
    product: {
      async findUnique({ where }) {
        requestedIds.push(where.id);
        return where.id === 12n ? sampleProduct() : null;
      },
    },
  });

  const invalidRes = responseRecorder();
  await controller.getProductById({ params: { id: '12x' } }, invalidRes);
  assert.equal(invalidRes.statusCode, 400);
  assert.deepEqual(requestedIds, []);

  const outOfRangeRes = responseRecorder();
  await controller.getProductById(
    { params: { id: '9223372036854775808' } },
    outOfRangeRes,
  );
  assert.equal(outOfRangeRes.statusCode, 400);
  assert.deepEqual(requestedIds, []);

  const missingRes = responseRecorder();
  await controller.getProductById({ params: { id: '13' } }, missingRes);
  assert.equal(missingRes.statusCode, 404);
  assert.deepEqual(missingRes.body, {
    success: false,
    message: 'Product not found.',
  });

  const foundRes = responseRecorder();
  await controller.getProductById({ params: { id: '12' } }, foundRes);
  assert.equal(foundRes.statusCode, 200);
  assert.equal(foundRes.body.data.id, '12');
  assert.deepEqual(requestedIds, [13n, 12n]);
});

test('GET categories returns active categories in stable order', async () => {
  let findManyArgs;
  const controller = createCatalogController({
    category: {
      async findMany(args) {
        findManyArgs = args;
        return [
          {
            id: 2n,
            name: 'Dairy',
            imageUrl: null,
            createdAt: new Date('2026-01-02T03:04:05.000Z'),
            isActive: true,
          },
        ];
      },
    },
  });
  const res = responseRecorder();

  await controller.listCategories({}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(findManyArgs, {
    where: { isActive: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  assert.deepEqual(res.body.data[0], {
    id: '2',
    name: 'Dairy',
    image_url: null,
    created_at: '2026-01-02T03:04:05.000Z',
    is_active: true,
  });
});
