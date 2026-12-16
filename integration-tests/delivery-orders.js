import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import test, { after } from 'node:test';
import { assertDisposableTestDatabase, prepareTestDatabaseEnvironment } from '../scripts/integration-database.js';

const testDatabaseUrl = prepareTestDatabaseEnvironment();
await assertDisposableTestDatabase(testDatabaseUrl);
const originalSecret = process.env.JWT_SECRET;
const secret = randomUUID();
process.env.JWT_SECRET = secret;
const [{ default: prisma }, { createDeliveryRouter }, { createAdminRouter }, { createOrderRouter }, { createTestAuthentication }] = await Promise.all([
  import('../src/config/database.js'),
  import('../src/modules/delivery/delivery.routes.js'),
  import('../src/modules/admin/admin.routes.js'),
  import('../src/modules/order/order.routes.js'),
  import('../test-support/auth.js'),
]);
const authentication = createTestAuthentication(secret);

after(async () => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
  await prisma.$disconnect();
});

async function fixture() {
  const ids = { users: [], orders: [], assignments: [], households: [], products: [] };
  const createUser = async (role, label) => {
    const user = await prisma.user.create({ data: {
      fullName: `${label} ${randomUUID().slice(0, 6)}`,
      email: `${randomUUID()}@delivery.integration.test`,
      passwordHash: 'integration-only', role, isActive: true,
    } });
    ids.users.push(user.id);
    return user;
  };
  const admin = await createUser('ADMIN', 'Admin');
  const customer = await createUser('CUSTOMER', 'Customer');
  const partner = await createUser('DELIVERY_PARTNER', 'Partner');
  const partnerTwo = await createUser('DELIVERY_PARTNER', 'Partner Two');
  const household = await prisma.household.create({ data: {
    name: `Delivery Group ${randomUUID()}`,
    joinCode: `DP-${randomUUID().slice(0, 8).toUpperCase()}`,
    createdBy: customer.id,
  } });
  ids.households.push(household.id);
  const product = await prisma.product.create({ data: { name: `Delivery Product ${randomUUID()}`, price: '12.50', stockQuantity: 2, isAvailable: true } });
  ids.products.push(product.id);

  async function createOrder({ status = 'preparing', assignedPartnerId = partner.id, group = false, paymentMethod = 'COD', paymentStatus = 'pending', createdAt } = {}) {
    const order = await prisma.order.create({ data: {
      userId: customer.id,
      ...(group ? { householdId: household.id, householdName: household.name } : {}),
      totalAmount: '25.00', status, paymentMethod, paymentStatus,
      assignedDeliveryPartnerId: assignedPartnerId,
      ...(createdAt ? { createdAt } : {}),
      deliveryAddressSnapshot: { tag: 'Home', area: 'Historical address', phone_number: '+911234567890' },
      items: { create: [{ productId: product.id, productName: 'Product at purchase', quantity: 2, unitPrice: '12.50' }] },
    } });
    ids.orders.push(order.id);
    return order;
  }
  async function createAssignment(order, deliveryPartnerId, status = 'PENDING', { id, createdAt, pickedUpAt = null, deliveredAt = null } = {}) {
    const assignment = await prisma.deliveryAssignment.create({ data: {
      ...(id ? { id } : {}),
      orderId: order.id, deliveryPartnerId, adminUserId: admin.id, status,
      ...(createdAt ? { createdAt } : {}),
      ...(status === 'ACCEPTED' ? { respondedAt: new Date(), acceptedAt: new Date() } : {}),
      ...(status === 'REJECTED' ? { respondedAt: new Date(), rejectionReason: 'Earlier rejection' } : {}),
      pickedUpAt,
      deliveredAt,
    } });
    ids.assignments.push(assignment.id);
    return assignment;
  }
  return {
    ids, admin, customer, partner, partnerTwo, household, product,
    adminToken: authentication.issueToken(admin.id, 'ADMIN'),
    partnerToken: authentication.issueToken(partner.id, 'DELIVERY_PARTNER'),
    partnerTwoToken: authentication.issueToken(partnerTwo.id, 'DELIVERY_PARTNER'),
    customerToken: authentication.issueToken(customer.id, 'CUSTOMER'),
    createOrder, createAssignment,
  };
}

async function cleanup(data) {
  await prisma.deliveryAssignment.deleteMany({ where: { orderId: { in: data.ids.orders } } });
  await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: data.ids.orders } } });
  await prisma.razorpayCheckoutAttempt.deleteMany({ where: { orderId: { in: data.ids.orders } } });
  await prisma.order.deleteMany({ where: { id: { in: data.ids.orders } } });
  await prisma.product.deleteMany({ where: { id: { in: data.ids.products } } });
  await prisma.household.deleteMany({ where: { id: { in: data.ids.households } } });
  await prisma.user.deleteMany({ where: { id: { in: data.ids.users } } });
}

async function withFixture(callback) {
  const data = await fixture();
  try { await callback(data); }
  finally { await cleanup(data); }
}

async function withServer(callback) {
  const app = express();
  app.use(express.json());
  app.use('/api/delivery', createDeliveryRouter(prisma, { authenticate: authentication.authenticate }));
  app.use('/api/admin', createAdminRouter(prisma, { authenticate: authentication.authenticate }));
  app.use('/api/orders', createOrderRouter(prisma, { authenticate: authentication.authenticate }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function request(base, token, path, { method = 'GET', body } = {}) {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() };
}

test('PostgreSQL delivery queue scopes active assignments, paginates and preserves purchase/group snapshots', async () => {
  await withFixture(async ({ partner, partnerTwo, household, partnerToken, createOrder, createAssignment }) => {
    const first = await createOrder({ group: true });
    await createAssignment(first, partner.id);
    const second = await createOrder();
    await createAssignment(second, partner.id, 'ACCEPTED');
    const rejectedOrder = await createOrder({ assignedPartnerId: null });
    await createAssignment(rejectedOrder, partner.id, 'REJECTED');
    const cancelledOrder = await createOrder({ assignedPartnerId: null });
    await createAssignment(cancelledOrder, partner.id, 'CANCELLED');
    const foreignOrder = await createOrder({ assignedPartnerId: partnerTwo.id });
    await createAssignment(foreignOrder, partnerTwo.id);
    await withServer(async (base) => {
      const page = await request(base, partnerToken, '/api/delivery/orders?limit=1&page=1');
      assert.equal(page.status, 200);
      assert.equal(page.json.pagination.total, 2);
      assert.equal(page.json.data.length, 1);
      const row = page.json.data[0];
      assert.equal(row.assignment.status, 'ACCEPTED');
      assert.equal(row.order.id, second.id.toString());
      const pageTwo = await request(base, partnerToken, '/api/delivery/orders?limit=1&page=2');
      assert.equal(pageTwo.json.data[0].order.id, first.id.toString());
      assert.equal(pageTwo.json.data[0].order.householdId, household.id.toString());
      assert.equal(pageTwo.json.data[0].order.householdName, household.name);
      assert.equal(pageTwo.json.data[0].order.items[0].productName, 'Product at purchase');
      assert.equal(pageTwo.json.data[0].order.deliveryAddress.area, 'Historical address');
    });
  });
});

test('PostgreSQL partner details and responses hide foreign assignment ownership', async () => {
  await withFixture(async ({ partner, partnerTwo, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    await createAssignment(order, partnerTwo.id);
    await withServer(async (base) => {
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${order.id}`)).status, 404);
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${order.id}/accept`, { method: 'POST' })).status, 404);
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${order.id}/reject`, { method: 'POST', body: { reason: 'No' } })).status, 404);
    });
  });
});

test('PostgreSQL accept is one-shot and leaves order status unchanged', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    const assignment = await createAssignment(order, partner.id);
    await withServer(async (base) => {
      const result = await request(base, partnerToken, `/api/delivery/orders/${order.id}/accept`, { method: 'POST' });
      assert.equal(result.status, 200);
      assert.equal(result.json.data.status, 'ACCEPTED');
      assert.ok(result.json.data.respondedAt);
      assert.ok(result.json.data.acceptedAt);
      assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'preparing');
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${order.id}/accept`, { method: 'POST' })).status, 409);
      assert.equal((await prisma.deliveryAssignment.findUnique({ where: { id: assignment.id } })).status, 'ACCEPTED');
    });
  });
});

test('PostgreSQL rejection retains history, clears only the pointer, and permits Admin reassignment', async () => {
  await withFixture(async ({ partner, partnerTwo, adminToken, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    const rejected = await createAssignment(order, partner.id);
    await withServer(async (base) => {
      const result = await request(base, partnerToken, `/api/delivery/orders/${order.id}/reject`, { method: 'POST', body: { reason: '  Route unavailable  ' } });
      assert.equal(result.status, 200);
      assert.equal(result.json.data.rejectionReason, 'Route unavailable');
      assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).assignedDeliveryPartnerId, null);
      assert.equal((await prisma.deliveryAssignment.findUnique({ where: { id: rejected.id } })).status, 'REJECTED');
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${order.id}/reject`, { method: 'POST', body: { reason: 'Again' } })).status, 409);
      const reassigned = await request(base, adminToken, `/api/admin/orders/${order.id}/assign-delivery-partner`, { method: 'POST', body: { deliveryPartnerId: partnerTwo.id, expectedStatus: 'preparing' } });
      assert.equal(reassigned.status, 201);
      assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).assignedDeliveryPartnerId, partnerTwo.id);
      const history = await prisma.deliveryAssignment.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' } });
      assert.deepEqual(history.map((row) => row.status), ['REJECTED', 'PENDING']);
    });
  });
});

test('PostgreSQL concurrent accept requests produce one accepted result and one conflict', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    await createAssignment(order, partner.id);
    await withServer(async (base) => {
      const path = `/api/delivery/orders/${order.id}/accept`;
      const results = await Promise.all([
        request(base, partnerToken, path, { method: 'POST' }),
        request(base, partnerToken, path, { method: 'POST' }),
      ]);
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
      assert.equal(await prisma.deliveryAssignment.count({ where: { orderId: order.id, status: 'ACCEPTED' } }), 1);
    });
  });
});

test('PostgreSQL concurrent accept and reject serialize to a single terminal assignment response', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    await createAssignment(order, partner.id);
    await withServer(async (base) => {
      const path = `/api/delivery/orders/${order.id}`;
      const results = await Promise.all([
        request(base, partnerToken, `${path}/accept`, { method: 'POST' }),
        request(base, partnerToken, `${path}/reject`, { method: 'POST', body: { reason: 'Cannot deliver' } }),
      ]);
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
      const saved = await prisma.deliveryAssignment.findFirst({ where: { orderId: order.id } });
      assert.ok(['ACCEPTED', 'REJECTED'].includes(saved.status));
      const savedOrder = await prisma.order.findUnique({ where: { id: order.id } });
      assert.equal(savedOrder.assignedDeliveryPartnerId, saved.status === 'REJECTED' ? null : partner.id);
    });
  });
});

test('PostgreSQL terminal and non-preparing orders cannot accept assignments', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder({ status: 'cancelled' });
    await createAssignment(order, partner.id);
    await withServer(async (base) => {
      const result = await request(base, partnerToken, `/api/delivery/orders/${order.id}/accept`, { method: 'POST' });
      assert.equal(result.status, 409);
      assert.equal((await prisma.deliveryAssignment.findFirst({ where: { orderId: order.id } })).status, 'PENDING');
    });
  });
});

test('PostgreSQL pickup, out-for-delivery and completion enforce lifecycle and persist actor history', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const codOrder = await createOrder();
    await createAssignment(codOrder, partner.id);
    const rejectedOrder = await createOrder({ assignedPartnerId: null });
    await createAssignment(rejectedOrder, partner.id, 'REJECTED');
    const razorpayGroupOrder = await createOrder({
      group: true,
      paymentMethod: 'razorpay',
      paymentStatus: 'paid',
    });
    await createAssignment(razorpayGroupOrder, partner.id, 'ACCEPTED');

    await withServer(async (base) => {
      const codPath = `/api/delivery/orders/${codOrder.id}`;
      assert.equal((await request(base, partnerToken, `${codPath}/pickup`, { method: 'POST' })).status, 409);
      assert.equal((await request(base, partnerToken, `${codPath}/out-for-delivery`, { method: 'POST' })).status, 409);
      assert.equal((await request(base, partnerToken, `${codPath}/deliver`, { method: 'POST' })).status, 409);
      assert.equal((await request(base, partnerToken, `/api/delivery/orders/${rejectedOrder.id}/pickup`, { method: 'POST' })).status, 409);

      const accepted = await request(base, partnerToken, `${codPath}/accept`, { method: 'POST' });
      assert.equal(accepted.status, 200);
      const picked = await request(base, partnerToken, `${codPath}/pickup`, { method: 'POST' });
      assert.equal(picked.status, 200);
      assert.ok(picked.json.data.pickedUpAt);
      assert.equal((await request(base, partnerToken, `${codPath}/pickup`, { method: 'POST' })).status, 409);
      const prematureDeliver = await request(base, partnerToken, `${codPath}/deliver`, { method: 'POST' });
      assert.equal(prematureDeliver.status, 409);
      const out = await request(base, partnerToken, `${codPath}/out-for-delivery`, { method: 'POST' });
      assert.equal(out.status, 200);
      assert.equal(out.json.data.status, 'out_for_delivery');
      const completed = await request(base, partnerToken, `${codPath}/deliver`, { method: 'POST' });
      assert.equal(completed.status, 200);
      assert.equal(completed.json.data.status, 'delivered');
      assert.equal((await request(base, partnerToken, `${codPath}/deliver`, { method: 'POST' })).status, 409);

      const savedCod = await prisma.order.findUnique({ where: { id: codOrder.id } });
      assert.equal(savedCod.status, 'delivered');
      const codAssignment = await prisma.deliveryAssignment.findFirst({ where: { orderId: codOrder.id } });
      assert.ok(codAssignment.pickedUpAt);
      assert.ok(codAssignment.deliveredAt);
      const codHistory = await prisma.orderStatusHistory.findMany({ where: { orderId: codOrder.id }, orderBy: { createdAt: 'asc' } });
      assert.deepEqual(codHistory.map((entry) => [entry.previousStatus, entry.newStatus]), [
        ['preparing', 'out_for_delivery'], ['out_for_delivery', 'delivered'],
      ]);
      for (const entry of codHistory) {
        assert.equal(entry.actorUserId, partner.id);
        assert.equal(entry.actorRole, 'DELIVERY_PARTNER');
        assert.ok(entry.reason);
      }
      assert.equal(codHistory[0].createdAt.toISOString(), out.json.data.occurredAt);
      assert.equal(codHistory[1].createdAt.toISOString(), completed.json.data.occurredAt);

      const razorpayPath = `/api/delivery/orders/${razorpayGroupOrder.id}`;
      assert.equal((await request(base, partnerToken, `${razorpayPath}/out-for-delivery`, { method: 'POST' })).status, 409);
      assert.equal((await request(base, partnerToken, `${razorpayPath}/deliver`, { method: 'POST' })).status, 409);
      assert.equal((await request(base, partnerToken, `${razorpayPath}/pickup`, { method: 'POST' })).status, 200);
      assert.equal((await request(base, partnerToken, `${razorpayPath}/out-for-delivery`, { method: 'POST' })).status, 200);
      assert.equal((await request(base, partnerToken, `${razorpayPath}/deliver`, { method: 'POST' })).status, 200);
      const groupSaved = await prisma.order.findUnique({ where: { id: razorpayGroupOrder.id } });
      assert.equal(groupSaved.paymentStatus, 'paid');
      assert.equal(groupSaved.householdId, razorpayGroupOrder.householdId);
      assert.equal(groupSaved.householdName, razorpayGroupOrder.householdName);
    });
  });
});

test('PostgreSQL concurrent delivery transitions and customer/Admin status requests cannot overwrite each other', async () => {
  await withFixture(async ({ partner, partnerToken, customerToken, adminToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    await createAssignment(order, partner.id, 'ACCEPTED', { pickedUpAt: new Date() });
    await withServer(async (base) => {
      const deliveryPath = `/api/delivery/orders/${order.id}`;
      const outResults = await Promise.all([
        request(base, partnerToken, `${deliveryPath}/out-for-delivery`, { method: 'POST' }),
        request(base, partnerToken, `${deliveryPath}/out-for-delivery`, { method: 'POST' }),
      ]);
      assert.deepEqual(outResults.map((result) => result.status).sort(), [200, 409]);

      const externalRaces = await Promise.all([
        request(base, partnerToken, `${deliveryPath}/deliver`, { method: 'POST' }),
        request(base, customerToken, `/api/orders/${order.id}/cancel`, { method: 'POST' }),
        request(base, adminToken, `/api/admin/orders/${order.id}/status`, {
          method: 'PATCH',
          body: { status: 'preparing', expectedStatus: 'placed', reason: 'Admin race test' },
        }),
      ]);
      assert.deepEqual(externalRaces.map((result) => result.status).sort(), [200, 409, 409]);
      assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'delivered');
      assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: order.id } }), 2);
      assert.equal((await prisma.deliveryAssignment.findFirst({ where: { orderId: order.id } })).deliveredAt instanceof Date, true);
    });
  });
});

test('PostgreSQL rolls back delivery status when history insertion fails and permits retry', async () => {
  await withFixture(async ({ partner, partnerToken, createOrder, createAssignment }) => {
    const order = await createOrder();
    await createAssignment(order, partner.id, 'ACCEPTED', { pickedUpAt: new Date() });
    const suffix = randomUUID().replaceAll('-', '');
    const triggerName = `fail_delivery_history_${suffix}`;
    const functionName = `${triggerName}_fn`;
    let triggerInstalled = false;
    try {
      await prisma.$executeRawUnsafe(`CREATE FUNCTION public.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.order_id = ${order.id} THEN RAISE EXCEPTION 'injected delivery history failure'; END IF; RETURN NEW; END; $$`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON public.order_status_history FOR EACH ROW EXECUTE FUNCTION public.${functionName}()`);
      triggerInstalled = true;
      await withServer(async (base) => {
        const path = `/api/delivery/orders/${order.id}/out-for-delivery`;
        assert.equal((await request(base, partnerToken, path, { method: 'POST' })).status, 500);
        assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'preparing');
        assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: order.id } }), 0);
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.order_status_history`);
        triggerInstalled = false;
        const retry = await request(base, partnerToken, path, { method: 'POST' });
        assert.equal(retry.status, 200);
        assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'out_for_delivery');
        assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: order.id } }), 1);
      });
    } finally {
      if (triggerInstalled) await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${triggerName} ON public.order_status_history`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.${functionName}()`);
    }
  });
});

test('PostgreSQL delivery history sorts by completion time, applies deterministic ties, paginates, and remains partner-scoped', async () => {
  await withFixture(async ({ partner, partnerTwo, household, partnerToken, createOrder, createAssignment }) => {
    const at = (value) => new Date(`2026-11-22T${value}:00Z`);
    const makeDelivered = async ({ orderCreated, delivered, assigned, paymentMethod = 'COD', paymentStatus = 'pending', group = false, assignmentId }) => {
      const order = await createOrder({
        status: 'delivered', group, paymentMethod, paymentStatus, createdAt: at(orderCreated),
      });
      const assignment = await createAssignment(order, partner.id, 'ACCEPTED', {
        id: assignmentId,
        createdAt: at(assigned),
        pickedUpAt: at(assigned),
        deliveredAt: at(delivered),
      });
      return { order, assignment };
    };

    // The older order was completed most recently, so it must lead history.
    const olderRecentDelivery = await makeDelivered({ orderCreated: '08:00', assigned: '08:10', delivered: '16:00' });
    const newerEarlierDelivery = await makeDelivered({ orderCreated: '15:00', assigned: '15:10', delivered: '12:00' });
    const tieNewerOrder = await makeDelivered({ orderCreated: '11:00', assigned: '10:00', delivered: '14:00', group: true, paymentMethod: 'razorpay', paymentStatus: 'paid' });
    const tieOlderOrderLaterAssignment = await makeDelivered({ orderCreated: '10:00', assigned: '13:00', delivered: '14:00' });
    const tieOlderOrderEarlierAssignment = await makeDelivered({ orderCreated: '09:00', assigned: '12:00', delivered: '14:00' });
    const tieIdLower = await makeDelivered({
      orderCreated: '08:00', assigned: '11:00', delivered: '13:00',
      assignmentId: '11111111-1111-4111-8111-111111111111',
    });
    const tieIdHigher = await makeDelivered({
      orderCreated: '08:00', assigned: '11:00', delivered: '13:00',
      assignmentId: '11111111-1111-4111-8111-111111111112',
    });

    const pendingOrder = await createOrder();
    await createAssignment(pendingOrder, partner.id);
    const acceptedOpenOrder = await createOrder();
    await createAssignment(acceptedOpenOrder, partner.id, 'ACCEPTED');
    const rejectedDeliveredOrder = await createOrder({ status: 'delivered', assignedPartnerId: null });
    await createAssignment(rejectedDeliveredOrder, partner.id, 'REJECTED', { deliveredAt: at('17:00') });
    const missingTimestampOrder = await createOrder({ status: 'delivered' });
    await createAssignment(missingTimestampOrder, partner.id, 'ACCEPTED');
    const foreignDeliveredOrder = await createOrder({ status: 'delivered', assignedPartnerId: partnerTwo.id });
    await createAssignment(foreignDeliveredOrder, partnerTwo.id, 'ACCEPTED', {
      pickedUpAt: at('17:00'), deliveredAt: at('18:00'),
    });

    await withServer(async (base) => {
      const pageOne = await request(base, partnerToken, '/api/delivery/history?page=1&limit=2');
      assert.equal(pageOne.status, 200);
      assert.deepEqual(pageOne.json.pagination, { page: 1, limit: 2, total: 7, totalPages: 4 });
      assert.deepEqual(pageOne.json.data.map((row) => row.assignment.id), [
        olderRecentDelivery.assignment.id,
        tieNewerOrder.assignment.id,
      ]);
      assert.equal(pageOne.json.data[0].order.createdAt, olderRecentDelivery.order.createdAt.toISOString());
      assert.equal(pageOne.json.data[0].assignment.deliveredAt, olderRecentDelivery.assignment.deliveredAt.toISOString());
      assert.equal(pageOne.json.data[1].order.paymentMethod, 'razorpay');
      assert.equal(pageOne.json.data[1].order.paymentStatus, 'paid');
      assert.equal(pageOne.json.data[1].order.householdId, household.id.toString());
      assert.equal(pageOne.json.data[1].order.householdName, household.name);
      assert.equal(pageOne.json.data[1].order.items[0].productName, 'Product at purchase');
      assert.equal(pageOne.json.data[1].order.deliveryAddress.area, 'Historical address');

      const pageTwo = await request(base, partnerToken, '/api/delivery/history?page=2&limit=2');
      assert.deepEqual(pageTwo.json.data.map((row) => row.assignment.id), [
        tieOlderOrderLaterAssignment.assignment.id,
        tieOlderOrderEarlierAssignment.assignment.id,
      ]);
      const pageThree = await request(base, partnerToken, '/api/delivery/history?page=3&limit=2');
      assert.deepEqual(pageThree.json.data.map((row) => row.assignment.id), [
        tieIdHigher.assignment.id,
        tieIdLower.assignment.id,
      ]);
      const pageFour = await request(base, partnerToken, '/api/delivery/history?page=4&limit=2');
      assert.deepEqual(pageFour.json.data.map((row) => row.assignment.id), [newerEarlierDelivery.assignment.id]);
      assert.equal(pageFour.json.data[0].order.paymentMethod, 'COD');
      assert.equal(pageFour.json.data[0].order.householdId, null);

      const responseText = JSON.stringify(pageOne.json);
      assert.equal(responseText.includes('passwordHash'), false);
      assert.equal(responseText.includes('razorpaySignature'), false);
      for (const query of ['page=0', 'limit=101', 'page=nope', 'partnerId=' + partnerTwo.id]) {
        assert.equal((await request(base, partnerToken, `/api/delivery/history?${query}`)).status, 400);
      }
    });
  });
});

test('PostgreSQL delivery history returns an empty page when the partner has no delivered assignments', async () => {
  await withFixture(async ({ partnerToken }) => {
    await withServer(async (base) => {
      const response = await request(base, partnerToken, '/api/delivery/history');
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.data, []);
      assert.deepEqual(response.json.pagination, { page: 1, limit: 20, total: 0, totalPages: 0 });
    });
  });
});
