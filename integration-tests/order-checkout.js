import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after, before } from 'node:test';
import jwt from 'jsonwebtoken';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalJwtSecret = process.env.JWT_SECRET;
const testJwtSecret = randomUUID();
process.env.JWT_SECRET = testJwtSecret;

const [{ default: prisma }, { createOrderRouter }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/order/order.routes.js'),
]);

async function createCustomer(fixture) {
  const customer = await prisma.user.create({
    data: {
      fullName: 'Checkout Integration Customer',
      email: `${randomUUID()}@checkout.integration.test`,
      passwordHash: 'integration-test-only',
      role: 'CUSTOMER',
    },
  });
  fixture.userIds.push(customer.id);

  const address = await prisma.customerAddress.create({
    data: {
      userId: customer.id,
      id: randomUUID(),
      tag: 'Home',
      houseNo: '10 Integration Road',
      area: 'Test District',
      landmark: '',
      recipientName: 'Integration Customer',
      phoneNumber: '+91 98765 43210',
    },
  });
  return { customer, address };
}

async function createFixture({ price = '21.23', stockQuantity = 4, maxPurchaseQuantity = null } = {}) {
  const fixture = {
    userIds: [],
    categoryIds: [],
    productIds: [],
  };
  try {
    const primary = await createCustomer(fixture);
    const category = await prisma.category.create({
      data: {
        name: `Checkout Integration ${randomUUID()}`,
        isActive: true,
      },
    });
    fixture.categoryIds.push(category.id);

    const product = await prisma.product.create({
      data: {
        name: `Checkout Integration Product ${randomUUID()}`,
        price,
        categoryId: category.id,
        stockQuantity,
        maxPurchaseQuantity,
        isAvailable: true,
      },
    });
    fixture.productIds.push(product.id);

    return { ...fixture, primary, product };
  } catch (error) {
    await cleanupFixture(fixture);
    throw error;
  }
}

async function cleanupFixture(fixture) {
  const orderConditions = [];
  if (fixture.userIds.length > 0) {
    orderConditions.push({ userId: { in: fixture.userIds } });
  }
  if (fixture.productIds.length > 0) {
    orderConditions.push({
      items: { some: { productId: { in: fixture.productIds } } },
    });
  }

  if (orderConditions.length > 0) {
    const orders = await prisma.order.findMany({
      where: { OR: orderConditions },
      select: { id: true },
    });
    if (orders.length > 0) {
      await prisma.orderStatusHistory.deleteMany({
        where: { orderId: { in: orders.map((order) => order.id) } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: orders.map((order) => order.id) } },
      });
    }
  }

  if (fixture.userIds.length > 0) {
    await prisma.customerAddress.deleteMany({
      where: { userId: { in: fixture.userIds } },
    });
  }
  if (fixture.productIds.length > 0) {
    await prisma.product.deleteMany({
      where: { id: { in: fixture.productIds } },
    });
  }
  if (fixture.categoryIds.length > 0) {
    await prisma.category.deleteMany({
      where: { id: { in: fixture.categoryIds } },
    });
  }
  if (fixture.userIds.length > 0) {
    await prisma.user.deleteMany({
      where: { id: { in: fixture.userIds } },
    });
  }
}

async function withApi(database, callback) {
  const api = express();
  api.use(express.json());
  api.use('/api/orders', createOrderRouter(database));
  const server = api.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}/api/orders/checkout`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function token(userId) {
  return jwt.sign({ role: 'CUSTOMER' }, testJwtSecret, {
    algorithm: 'HS256',
    subject: userId,
    expiresIn: '5m',
  });
}

function checkoutPayload(addressId, productId, quantity = 1) {
  return {
    addressId,
    items: [{ productId: productId.toString(), quantity }],
    paymentMethod: 'COD',
  };
}

async function request(url, userId, body) {
  return fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token(userId)}`,
      'content-type': 'application/json',
      connection: 'close',
    },
    body: JSON.stringify(body),
  });
}

async function trackingRequest(url, userId) {
  return fetch(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token(userId)}`,
      connection: 'close',
    },
  });
}

function failOrderCreateAfterStockUpdate(database) {
  return {
    $transaction(callback, options) {
      const run = (transaction) => {
        const orderModel = new Proxy(transaction.order, {
          get(target, property) {
            if (property === 'create') {
              return async () => {
                throw new Error('Injected order creation failure.');
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const transactionProxy = new Proxy(transaction, {
          get(target, property) {
            if (property === 'order') return orderModel;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return callback(transactionProxy);
      };

      return options === undefined
        ? database.$transaction(run)
        : database.$transaction(run, options);
    },
  };
}

function synchronizeTransactions(database, requiredArrivals) {
  let arrivals = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  return {
    $transaction(callback, options) {
      const run = async (transaction) => {
        arrivals += 1;
        if (arrivals === requiredArrivals) release();
        await gate;
        return callback(transaction);
      };
      return options === undefined
        ? database.$transaction(run)
        : database.$transaction(run, options);
    },
  };
}

before(async () => {
  await prisma.$connect();
});

after(async () => {
  await prisma.$disconnect();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

test('real PostgreSQL checkout persists order, items, server price, and stock decrement', async () => {
  const fixture = await createFixture({ price: '21.23', stockQuantity: 4 });
  try {
    await withApi(prisma, async (url) => {
      const response = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(fixture.primary.address.id, fixture.product.id, 2),
      );
      assert.equal(response.status, 201);
      const body = await response.json();
      const { orderId, ...orderSummary } = body.data;
      assert.match(orderId, /^\d+$/);
      assert.deepEqual(orderSummary, {
        status: 'placed',
        paymentMethod: 'COD',
        paymentStatus: 'pending',
        subtotal: '42.46',
        deliveryFee: '30.00',
        totalAmount: '72.46',
      });

      const order = await prisma.order.findUnique({
        where: { id: BigInt(orderId) },
        include: { items: true },
      });
      assert.equal(order.userId, fixture.primary.customer.id);
      assert.equal(order.totalAmount.toFixed(2), '72.46');
      assert.equal(order.items.length, 1);
      assert.equal(order.items[0].productId, fixture.product.id);
      assert.equal(order.items[0].quantity, 2);
      assert.equal(order.items[0].unitPrice.toFixed(2), '21.23');
      assert.deepEqual(order.deliveryAddressSnapshot, {
        id: fixture.primary.address.id,
        tag: 'Home',
        house_no: '10 Integration Road',
        area: 'Test District',
        landmark: '',
        recipient_name: 'Integration Customer',
        phone_number: '+91 98765 43210',
      });

      const product = await prisma.product.findUnique({
        where: { id: fixture.product.id },
        select: { stockQuantity: true },
      });
      assert.equal(product.stockQuantity, 2);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL checkout enforces address ownership', async () => {
  const fixture = await createFixture();
  try {
    const otherCustomer = await createCustomer(fixture);
    await withApi(prisma, async (url) => {
      const response = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(otherCustomer.address.id, fixture.product.id),
      );
      assert.equal(response.status, 404);
      assert.equal(
        await prisma.order.count({
          where: { userId: fixture.primary.customer.id },
        }),
        0,
      );
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL COD checkout rejects quantity above configured purchase limit', async () => {
  const fixture = await createFixture({ stockQuantity: 20, maxPurchaseQuantity: 5 });
  try {
    await withApi(prisma, async (url) => {
      const response = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(fixture.primary.address.id, fixture.product.id, 6),
      );
      assert.equal(response.status, 422);
      assert.equal(await prisma.order.count({ where: { userId: fixture.primary.customer.id } }), 0);
      assert.equal((await prisma.product.findUnique({ where: { id: fixture.product.id } })).stockQuantity, 20);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL transaction rolls back stock when order creation fails', async () => {
  const fixture = await createFixture({ stockQuantity: 3 });
  try {
    await withApi(failOrderCreateAfterStockUpdate(prisma), async (url) => {
      const response = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(fixture.primary.address.id, fixture.product.id, 2),
      );
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), {
        success: false,
        message: 'Unable to complete checkout.',
      });

      const [product, orderCount] = await Promise.all([
        prisma.product.findUnique({
          where: { id: fixture.product.id },
          select: { stockQuantity: true },
        }),
        prisma.order.count({
          where: { userId: fixture.primary.customer.id },
        }),
      ]);
      assert.equal(product.stockQuantity, 3);
      assert.equal(orderCount, 0);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL row locks prevent concurrent checkouts from overselling', async () => {
  const fixture = await createFixture({ stockQuantity: 1 });
  try {
    const synchronizedDatabase = synchronizeTransactions(prisma, 2);
    await withApi(synchronizedDatabase, async (url) => {
      const responses = await Promise.all([
        request(
          url,
          fixture.primary.customer.id,
          checkoutPayload(fixture.primary.address.id, fixture.product.id),
        ),
        request(
          url,
          fixture.primary.customer.id,
          checkoutPayload(fixture.primary.address.id, fixture.product.id),
        ),
      ]);
      assert.deepEqual(
        responses.map((response) => response.status).sort((a, b) => a - b),
        [201, 409],
      );

      const [product, orderCount, orderItemCount] = await Promise.all([
        prisma.product.findUnique({
          where: { id: fixture.product.id },
          select: { stockQuantity: true },
        }),
        prisma.order.count({
          where: { userId: fixture.primary.customer.id },
        }),
        prisma.orderItem.count({
          where: {
            order: { userId: fixture.primary.customer.id },
            productId: fixture.product.id,
          },
        }),
      ]);
      assert.equal(product.stockQuantity, 0);
      assert.equal(orderCount, 1);
      assert.equal(orderItemCount, 1);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL cancellation serializes concurrent requests and preserves paid status', async () => {
  const fixture = await createFixture({ price: '21.23', stockQuantity: 4 });
  try {
    await prisma.product.update({
      where: { id: fixture.product.id },
      data: { stockQuantity: { decrement: 1 } },
    });
    const order = await prisma.order.create({
      data: {
        userId: fixture.primary.customer.id,
        totalAmount: fixture.product.price,
        status: 'placed',
        deliveryAddressSnapshot: {
          id: fixture.primary.address.id,
          tag: 'Home',
          house_no: fixture.primary.address.houseNo,
          area: fixture.primary.address.area,
          landmark: '',
          recipient_name: fixture.primary.address.recipientName,
          phone_number: fixture.primary.address.phoneNumber,
        },
        paymentMethod: 'razorpay',
        paymentStatus: 'paid',
        items: {
          create: [{
            productId: fixture.product.id,
            productName: fixture.product.name,
            quantity: 1,
            unitPrice: fixture.product.price,
          }],
        },
      },
    });

    await withApi(prisma, async (url) => {
      const cancellationUrl = url.replace('/checkout', `/${order.id}/cancel`);
      const responses = await Promise.all([
        request(cancellationUrl, fixture.primary.customer.id),
        request(cancellationUrl, fixture.primary.customer.id),
      ]);
      assert.deepEqual(
        responses.map((response) => response.status).sort((a, b) => a - b),
        [200, 409],
      );

      const successResponse = responses.find((response) => response.status === 200);
      const { data } = await successResponse.json();
      assert.equal(data.status, 'cancelled');
      assert.equal(data.paymentStatus, 'paid');
      assert.deepEqual(data.refund, {
        status: 'not_processed',
        message: 'Refund processing is separate and has not been initiated.',
      });

      const [savedOrder, product] = await Promise.all([
        prisma.order.findUnique({ where: { id: order.id } }),
        prisma.product.findUnique({
          where: { id: fixture.product.id },
          select: { stockQuantity: true },
        }),
      ]);
      assert.equal(savedOrder.status, 'cancelled');
      assert.equal(savedOrder.paymentStatus, 'paid');
      assert.equal(product.stockQuantity, 4);
      const history = await prisma.orderStatusHistory.findMany({ where: { orderId: order.id } });
      assert.equal(history.length, 1);
      assert.equal(history[0].previousStatus, 'placed');
      assert.equal(history[0].newStatus, 'cancelled');
      assert.equal(history[0].actorUserId, fixture.primary.customer.id);
      assert.equal(history[0].actorRole, 'CUSTOMER');
    });
  } finally {
    await cleanupFixture(fixture);
  }
});

test('PostgreSQL cancellation rolls back status and history when a stock restoration update affects zero rows', async () => {
  const fixture = await createFixture({ price: '12.40', stockQuantity: 4 });
  const triggerName = `skip_stock_restore_${randomUUID().replaceAll('-', '')}`;
  const functionName = `${triggerName}_fn`;
  let orderId;
  try {
    await withApi(prisma, async (url) => {
      const checkout = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(fixture.primary.address.id, fixture.product.id),
      );
      assert.equal(checkout.status, 201);
      orderId = BigInt((await checkout.json()).data.orderId);
      await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = ${fixture.product.id} AND NEW.stock_quantity > OLD.stock_quantity THEN RETURN NULL; END IF; RETURN NEW; END; $$`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON public.products FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);

      const response = await request(url.replace('/checkout', `/${orderId}/cancel`), fixture.primary.customer.id);
      assert.equal(response.status, 409);
      assert.equal((await prisma.order.findUnique({ where: { id: orderId } })).status, 'placed');
      assert.equal((await prisma.product.findUnique({ where: { id: fixture.product.id } })).stockQuantity, 3);
      assert.equal(await prisma.orderStatusHistory.count({ where: { orderId } }), 0);
    });
  } finally {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.products`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    await cleanupFixture(fixture);
  }
});

test('real PostgreSQL tracking returns owned order and assigned partner name safely', async () => {
  const fixture = await createFixture();
  try {
    await withApi(prisma, async (url) => {
      const checkout = await request(
        url,
        fixture.primary.customer.id,
        checkoutPayload(fixture.primary.address.id, fixture.product.id),
      );
      assert.equal(checkout.status, 201);
      const { orderId } = (await checkout.json()).data;
      const endpoint = url.replace('/checkout', `/${orderId}/tracking`);

      const beforeAssignment = await trackingRequest(
        endpoint,
        fixture.primary.customer.id,
      );
      assert.equal(beforeAssignment.status, 200);
      const unassigned = (await beforeAssignment.json()).data;
      assert.equal(unassigned.orderId, orderId);
      assert.equal(unassigned.status, 'placed');
      assert.equal(unassigned.assignmentStatus, 'unassigned');
      assert.equal(unassigned.deliveryPartner, null);
      assert.equal(unassigned.items[0].productId, fixture.product.id.toString());

      const partner = await prisma.user.create({
        data: {
          fullName: 'Tracking Integration Partner',
          email: `${randomUUID()}@tracking.integration.test`,
          passwordHash: 'private-integration-hash',
          role: 'DELIVERY_PARTNER',
        },
      });
      fixture.userIds.push(partner.id);
      await prisma.order.update({
        where: { id: BigInt(orderId) },
        data: { assignedDeliveryPartnerId: partner.id },
      });

      const assignedResponse = await trackingRequest(
        endpoint,
        fixture.primary.customer.id,
      );
      assert.equal(assignedResponse.status, 200);
      const assigned = (await assignedResponse.json()).data;
      assert.equal(assigned.assignmentStatus, 'assigned');
      assert.deepEqual(assigned.deliveryPartner, {
        name: 'Tracking Integration Partner',
      });
      assert.doesNotMatch(JSON.stringify(assigned), /private-integration-hash/);

      const otherCustomer = await createCustomer(fixture);
      const foreign = await trackingRequest(endpoint, otherCustomer.customer.id);
      assert.equal(foreign.status, 404);
    });
  } finally {
    await cleanupFixture(fixture);
  }
});
