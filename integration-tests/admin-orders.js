import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import {
  assertDisposableTestDatabase,
  prepareTestDatabaseEnvironment,
} from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalSecret = process.env.JWT_SECRET;
const secret = randomUUID();
process.env.JWT_SECRET = secret;

const [{ default: prisma }, { createAdminRouter }, { createTestAuthentication }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/admin/admin.routes.js'),
  import('../test-support/auth.js'),
]);
const authentication = createTestAuthentication(secret);

after(async () => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
  await prisma.$disconnect();
});

async function fixture() {
  const ids = { users: [], orders: [], products: [], households: [], attempts: [], assignments: [] };
  const createUser = async (role, label, isActive = true) => {
    const user = await prisma.user.create({
      data: {
        fullName: `${label} ${randomUUID().slice(0, 6)}`,
        email: `${randomUUID()}@admin-orders.integration.test`,
        passwordHash: 'integration-only',
        role,
        isActive,
      },
    });
    ids.users.push(user.id);
    return user;
  };
  const admin = await createUser('ADMIN', 'Admin');
  const adminTwo = await createUser('ADMIN', 'Admin Two');
  const customerA = await createUser('CUSTOMER', 'Customer A');
  const customerB = await createUser('CUSTOMER', 'Customer B');
  const deliveryPartner = await createUser('DELIVERY_PARTNER', 'Delivery');
  const deliveryPartnerTwo = await createUser('DELIVERY_PARTNER', 'Delivery Two');
  const inactiveDeliveryPartner = await createUser('DELIVERY_PARTNER', 'Inactive Delivery', false);
  const household = await prisma.household.create({
    data: {
      name: `Orders Household ${randomUUID()}`,
      joinCode: `AO-${randomUUID().slice(0, 8).toUpperCase()}`,
      createdBy: customerA.id,
    },
  });
  ids.households.push(household.id);
  const product = await prisma.product.create({
    data: { name: `Current Product ${randomUUID()}`, price: '99.99', stockQuantity: 5, isAvailable: true },
  });
  ids.products.push(product.id);

  async function createOrder({ customer, status = 'placed', paymentMethod = 'COD', paymentStatus = 'pending', createdAt, group = false, historicalName = 'Name at checkout', unitPrice = '12.50', assigned = false, total = '25.00' }) {
    const order = await prisma.order.create({
      data: {
        userId: customer.id,
        ...(group ? { householdId: household.id, householdName: household.name } : {}),
        totalAmount: total,
        status,
        paymentMethod,
        paymentStatus,
        ...(createdAt ? { createdAt } : {}),
        assignedDeliveryPartnerId: assigned ? deliveryPartner.id : null,
        deliveryAddressSnapshot: { tag: 'Home', area: 'Historical delivery area', phone_number: '+911234567890' },
        items: { create: [{ productId: product.id, productName: historicalName, quantity: 2, unitPrice }] },
      },
    });
    ids.orders.push(order.id);
    return order;
  }

  const now = new Date('2026-11-16T12:00:00.000Z');
  const first = await createOrder({ customer: customerA, createdAt: now, historicalName: 'Milk at purchase', unitPrice: '12.50', assigned: true });
  const second = await createOrder({ customer: customerA, createdAt: now, status: 'delivered', paymentMethod: 'razorpay', paymentStatus: 'paid', group: true, historicalName: 'Household Bread snapshot', unitPrice: '8.25', total: '16.50' });
  const third = await createOrder({ customer: customerB, createdAt: new Date('2026-11-15T12:00:00.000Z'), paymentMethod: 'COD' });
  const attempt = await prisma.razorpayCheckoutAttempt.create({
    data: {
      userId: customerA.id,
      idempotencyKey: randomUUID(),
      razorpayOrderId: `order_${randomUUID().replaceAll('-', '')}`,
      razorpayPaymentId: `pay_${randomUUID().replaceAll('-', '')}`,
      itemsSnapshot: [{ product_id: product.id.toString(), product_name: 'Household Bread snapshot', quantity: 2, unit_price: '8.25' }],
      addressSnapshot: { tag: 'Home', area: 'Historical delivery area' },
      totalAmount: '16.50',
      amountPaise: 1650n,
      status: 'completed',
      orderId: second.id,
      householdId: household.id,
      householdName: household.name,
    },
  });
  ids.attempts.push(attempt.id);
  const token = authentication.issueToken(admin.id, 'ADMIN');
  const tokenTwo = authentication.issueToken(adminTwo.id, 'ADMIN');
  return { ids, admin, adminTwo, customerA, customerB, deliveryPartner, deliveryPartnerTwo, inactiveDeliveryPartner, household, product, first, second, third, attempt, token, tokenTwo, createOrder };
}

async function cleanup(data) {
  await prisma.razorpayCheckoutAttempt.deleteMany({ where: { id: { in: data.ids.attempts } } });
  await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: data.ids.orders } } });
  await prisma.deliveryAssignment.deleteMany({ where: { orderId: { in: data.ids.orders } } });
  await prisma.order.deleteMany({ where: { id: { in: data.ids.orders } } });
  await prisma.product.deleteMany({ where: { id: { in: data.ids.products } } });
  await prisma.household.deleteMany({ where: { id: { in: data.ids.households } } });
  await prisma.user.deleteMany({ where: { id: { in: data.ids.users } } });
}

async function withServer(token, callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminRouter(prisma, { authenticate: authentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`, token); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, token, path, { method = 'GET', body } = {}) {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

async function withFixture(callback) {
  const data = await fixture();
  try { await callback(data); }
  finally { await cleanup(data); }
}

test('PostgreSQL Admin listing spans customers, searches identity/order ID, filters and paginates', async () => {
  await withFixture(async ({ customerA, customerB, first, second, token }) => {
    await withServer(token, async (base) => {
      const allA = await request(base, token, `/api/admin/orders?q=${encodeURIComponent(customerA.fullName)}&limit=1&page=1`);
      assert.equal(allA.status, 200);
      assert.equal(allA.json.pagination.total, 2);
      assert.equal(allA.json.data[0].customer.id, customerA.id);
      const page2 = await request(base, token, `/api/admin/orders?q=${encodeURIComponent(customerA.email)}&limit=1&page=2`);
      assert.equal(page2.json.pagination.page, 2);
      assert.equal(page2.json.data.length, 1);
      const byOrderId = await request(base, token, `/api/admin/orders?q=${first.id}`);
      assert.equal(byOrderId.json.data.length, 1);
      assert.equal(byOrderId.json.data[0].id, first.id.toString());
      const groupStatusPayment = await request(base, token, '/api/admin/orders?status=delivered&paymentMethod=razorpay');
      assert.equal(groupStatusPayment.status, 200);
      assert.ok(groupStatusPayment.json.data.some((order) => order.id === second.id.toString()));
      const dateFiltered = await request(base, token, '/api/admin/orders?startDate=2026-11-16&endDate=2026-11-16');
      assert.equal(dateFiltered.status, 200);
      assert.ok(dateFiltered.json.data.some((order) => order.customer.id === customerA.id));
      const customerBList = await request(base, token, `/api/admin/orders?q=${encodeURIComponent(customerB.email)}`);
      assert.equal(customerBList.json.data[0].customer.id, customerB.id);
    });
  });
});

test('PostgreSQL Admin details identify purchaser and household order and retain historical item snapshots', async () => {
  await withFixture(async ({ customerA, second, household, product, token }) => {
    await prisma.product.update({ where: { id: product.id }, data: { name: 'Renamed current product', price: '77.77' } });
    await withServer(token, async (base) => {
      const response = await request(base, token, `/api/admin/orders/${second.id}`);
      assert.equal(response.status, 200);
      const order = response.json.data;
      assert.equal(order.customer.id, customerA.id);
      assert.equal(order.is_group_order, true);
      assert.equal(order.household_id, household.id.toString());
      assert.equal(order.household_name, household.name);
      assert.equal(order.items[0].product_name, 'Household Bread snapshot');
      assert.equal(order.items[0].unit_price, '8.25');
      assert.equal(order.items[0].line_total, '16.50');
      assert.equal(order.total_amount, '16.50');
      assert.equal(order.gateway_references.razorpay_order_id.startsWith('order_'), true);
      assert.equal(order.delivery_address.area, 'Historical delivery area');
      assert.equal(order.delivery_partner, null);
      assert.equal(JSON.stringify(order).includes('reconciliationData'), false);
      assert.equal('delivery_fee' in order, false);
      assert.equal('discount' in order, false);
    });
  });
});

test('PostgreSQL Admin details return 404 for a nonexistent order', async () => {
  await withFixture(async ({ token }) => {
    await withServer(token, async (base) => {
      assert.equal((await request(base, token, '/api/admin/orders/9223372036854775807')).status, 404);
    });
  });
});

test('PostgreSQL Admin transition atomically records authenticated actor and leaves payment, stock, and group data unchanged', async () => {
  await withFixture(async ({ admin, first, product, token }) => {
    const beforeProduct = await prisma.product.findUnique({ where: { id: product.id }, select: { stockQuantity: true } });
    const beforeOrder = await prisma.order.findUnique({ where: { id: first.id } });
    await withServer(token, async (base) => {
      const response = await request(base, token, `/api/admin/orders/${first.id}/status`, {
        method: 'PATCH',
        body: { status: 'preparing', expectedStatus: 'placed', reason: '  Accepted for preparation  ' },
      });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.equal(response.json.data.status, 'preparing');
      assert.equal(response.json.data.history.actorUserId, admin.id);
      assert.equal(response.json.data.history.actorRole, 'ADMIN');
      assert.equal(response.json.data.history.reason, 'Accepted for preparation');
    });
    const [savedOrder, productAfter, histories] = await Promise.all([
      prisma.order.findUnique({ where: { id: first.id } }),
      prisma.product.findUnique({ where: { id: product.id }, select: { stockQuantity: true } }),
      prisma.orderStatusHistory.findMany({ where: { orderId: first.id } }),
    ]);
    assert.equal(savedOrder.status, 'preparing');
    assert.equal(savedOrder.paymentMethod, beforeOrder.paymentMethod);
    assert.equal(savedOrder.paymentStatus, beforeOrder.paymentStatus);
    assert.equal(savedOrder.assignedDeliveryPartnerId, beforeOrder.assignedDeliveryPartnerId);
    assert.deepEqual(productAfter, beforeProduct);
    assert.equal(histories.length, 1);
    assert.equal(histories[0].previousStatus, 'placed');
    assert.equal(histories[0].newStatus, 'preparing');
    assert.equal(histories[0].actorUserId, admin.id);
  });
});

test('PostgreSQL order transition rolls back when history insertion fails', async () => {
  await withFixture(async ({ first, token }) => {
    const triggerName = `fail_order_history_${randomUUID().replaceAll('-', '')}`;
    const functionName = `${triggerName}_fn`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.order_id = ${first.id} THEN RAISE EXCEPTION 'injected order history failure'; END IF; RETURN NEW; END; $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON public.order_status_history FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);
    try {
      await withServer(token, async (base) => {
        const response = await request(base, token, `/api/admin/orders/${first.id}/status`, {
          method: 'PATCH',
          body: { status: 'preparing', expectedStatus: 'placed', reason: 'Accepted for preparation' },
        });
        assert.equal(response.status, 500);
        assert.doesNotMatch(JSON.stringify(response.json), /injected order history failure/);
      });
      assert.equal((await prisma.order.findUnique({ where: { id: first.id } })).status, 'placed');
      assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: first.id } }), 0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.order_status_history`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
  });
});

test('PostgreSQL Admin assigns only an active Delivery Partner to a preparing order', async () => {
  await withFixture(async ({ admin, customerA, deliveryPartner, inactiveDeliveryPartner, token, createOrder }) => {
    const preparing = await createOrder({ customer: customerA, status: 'preparing' });
    await withServer(token, async (base) => {
      const assign = async (orderId, partnerId) => request(base, token, `/api/admin/orders/${orderId}/assign-delivery-partner`, {
        method: 'POST', body: { deliveryPartnerId: partnerId, expectedStatus: 'preparing' },
      });

      assert.equal((await assign(preparing.id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).status, 404, 'missing partner is not found');
      assert.equal((await assign(preparing.id, customerA.id)).status, 422, 'customer cannot be assigned');
      assert.equal((await assign(preparing.id, admin.id)).status, 422, 'admin cannot be assigned');
      assert.equal((await assign(preparing.id, inactiveDeliveryPartner.id)).status, 409, 'inactive partner cannot be assigned');

      const assigned = await assign(preparing.id, deliveryPartner.id);
      assert.equal(assigned.status, 201, JSON.stringify(assigned.json));
      assert.equal(assigned.json.data.assignment.status, 'PENDING');
      assert.equal(assigned.json.data.assignment.orderId, preparing.id.toString());
      assert.equal(assigned.json.data.deliveryPartner.id, deliveryPartner.id);
      assert.equal(assigned.json.data.assignedBy, admin.id);
      assert.equal((await prisma.order.findUnique({ where: { id: preparing.id } })).assignedDeliveryPartnerId, deliveryPartner.id);

      assert.equal((await assign(preparing.id, deliveryPartner.id)).status, 409, 'duplicate assignment is rejected');
      assert.equal((await assign(9223372036854775807n, deliveryPartner.id)).status, 404, 'missing order is not found');

      const placed = await createOrder({ customer: customerA, status: 'placed' });
      assert.equal((await assign(placed.id, deliveryPartner.id)).status, 409, 'placed order is ineligible');
      const delivered = await createOrder({ customer: customerA, status: 'delivered' });
      assert.equal((await assign(delivered.id, deliveryPartner.id)).status, 409, 'delivered order is ineligible');
      const cancelled = await createOrder({ customer: customerA, status: 'cancelled' });
      assert.equal((await assign(cancelled.id, deliveryPartner.id)).status, 409, 'cancelled order is ineligible');
    });
    const assignments = await prisma.deliveryAssignment.findMany({ where: { orderId: preparing.id } });
    assert.equal(assignments.length, 1);
    assert.equal(assignments[0].status, 'PENDING');
    assert.equal(assignments[0].adminUserId, admin.id);
  });
});

test('Two Admins concurrently assigning different partners create one active assignment', async () => {
  await withFixture(async ({ admin, adminTwo, customerA, deliveryPartner, deliveryPartnerTwo, token, tokenTwo, createOrder }) => {
    const preparing = await createOrder({ customer: customerA, status: 'preparing' });
    await withServer(token, async (base) => {
      const assign = (requestToken, partnerId) => request(base, requestToken, `/api/admin/orders/${preparing.id}/assign-delivery-partner`, {
        method: 'POST', body: { deliveryPartnerId: partnerId, expectedStatus: 'preparing' },
      });
      const results = await Promise.all([
        assign(token, deliveryPartner.id),
        assign(tokenTwo, deliveryPartnerTwo.id),
      ]);
      assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    });
    const [order, assignments] = await Promise.all([
      prisma.order.findUnique({ where: { id: preparing.id } }),
      prisma.deliveryAssignment.findMany({ where: { orderId: preparing.id, status: { in: ['PENDING', 'ACCEPTED'] } } }),
    ]);
    assert.equal(assignments.length, 1);
    assert.equal(order.assignedDeliveryPartnerId, assignments[0].deliveryPartnerId);
    assert.ok([deliveryPartner.id, deliveryPartnerTwo.id].includes(assignments[0].deliveryPartnerId));
    assert.ok([admin.id, adminTwo.id].includes(assignments[0].adminUserId));
    await assert.rejects(
      prisma.deliveryAssignment.create({
        data: {
          orderId: preparing.id,
          deliveryPartnerId: assignments[0].deliveryPartnerId === deliveryPartner.id ? deliveryPartnerTwo.id : deliveryPartner.id,
          adminUserId: assignments[0].adminUserId,
          status: 'PENDING',
        },
      }),
      (error) => error.code === 'P2002',
      'the PostgreSQL partial unique index rejects a second active assignment independently of route locking',
    );
  });
});

test('PostgreSQL rolls back the assigned order field when assignment record insertion fails', async () => {
  await withFixture(async ({ customerA, deliveryPartner, token, createOrder }) => {
    const preparing = await createOrder({ customer: customerA, status: 'preparing' });
    const triggerName = `fail_delivery_assignment_${randomUUID().replaceAll('-', '')}`;
    const functionName = `${triggerName}_fn`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.order_id = ${preparing.id} THEN RAISE EXCEPTION 'injected assignment insert failure'; END IF; RETURN NEW; END; $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON public.delivery_assignments FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);
    try {
      await withServer(token, async (base) => {
        const response = await request(base, token, `/api/admin/orders/${preparing.id}/assign-delivery-partner`, {
          method: 'POST', body: { deliveryPartnerId: deliveryPartner.id, expectedStatus: 'preparing' },
        });
        assert.equal(response.status, 500);
        assert.doesNotMatch(JSON.stringify(response.json), /injected assignment insert failure/);
      });
      assert.equal((await prisma.order.findUnique({ where: { id: preparing.id } })).assignedDeliveryPartnerId, null);
      assert.equal(await prisma.deliveryAssignment.count({ where: { orderId: preparing.id } }), 0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.delivery_assignments`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
  });
});

test('PostgreSQL order compare-and-set prevents assignment when eligibility changes', async () => {
  await withFixture(async ({ customerA, deliveryPartner, token, createOrder }) => {
    const preparing = await createOrder({ customer: customerA, status: 'preparing' });
    const triggerName = `skip_delivery_order_update_${randomUUID().replaceAll('-', '')}`;
    const functionName = `${triggerName}_fn`;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = ${preparing.id} AND NEW.assigned_delivery_partner_id IS NOT NULL THEN RETURN NULL; END IF; RETURN NEW; END; $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);
    try {
      await withServer(token, async (base) => {
        const response = await request(base, token, `/api/admin/orders/${preparing.id}/assign-delivery-partner`, {
          method: 'POST', body: { deliveryPartnerId: deliveryPartner.id, expectedStatus: 'preparing' },
        });
        assert.equal(response.status, 409);
      });
      assert.equal((await prisma.order.findUnique({ where: { id: preparing.id } })).assignedDeliveryPartnerId, null);
      assert.equal(await prisma.deliveryAssignment.count({ where: { orderId: preparing.id } }), 0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.orders`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
  });
});
