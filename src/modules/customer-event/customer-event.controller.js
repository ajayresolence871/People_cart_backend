import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
function positiveBigInt(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) return null;
  const id = BigInt(value);
  return id <= MAX_BIGINT ? id : null;
}
function fail(res, status, message) { return res.status(status).json({ success: false, message }); }

export function createCustomerEventController(database = prisma) {
  async function create(req, res) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'An event object is required.');
    const allowed = new Set(['eventType', 'productId', 'searchTerm', 'resultsCount', 'orderId']);
    if (Object.keys(body).some((key) => !allowed.has(key))) return fail(res, 400, 'Unsupported event field.');
    if (!['product_view', 'add_to_cart', 'search', 'checkout_completed'].includes(body.eventType)) return fail(res, 400, 'Unsupported event type.');
    const data = { userId: req.user.id, eventType: body.eventType };
    if (body.eventType === 'product_view' || body.eventType === 'add_to_cart') {
      const productId = positiveBigInt(body.productId);
      if (!productId) return fail(res, 400, 'productId must be a positive decimal string.');
      let exists;
      try { exists = await database.product.findUnique({ where: { id: productId }, select: { id: true } }); }
      catch { return fail(res, 500, 'Unable to record customer activity.'); }
      if (!exists) return fail(res, 404, 'Product not found.');
      data.productId = productId.toString();
    } else if (body.eventType === 'search') {
      if (typeof body.searchTerm !== 'string' || !body.searchTerm.trim() || body.searchTerm.length > 200 ||
          !Number.isSafeInteger(body.resultsCount) || body.resultsCount < 0) return fail(res, 400, 'A search term and non-negative resultsCount are required.');
      data.searchTerm = body.searchTerm.trim().replace(/\s+/g, ' ').toLowerCase();
      data.resultsCount = body.resultsCount;
    } else {
      const orderId = positiveBigInt(body.orderId);
      if (!orderId) return fail(res, 400, 'orderId must be a positive decimal string.');
      let order;
      try { order = await database.order.findFirst({ where: { id: orderId, userId: req.user.id, status: { not: 'cancelled' } }, select: { id: true, paymentMethod: true, paymentStatus: true } }); }
      catch { return fail(res, 500, 'Unable to record customer activity.'); }
      if (!order || (order.paymentMethod?.toLowerCase() !== 'cod' && order.paymentStatus?.toLowerCase() !== 'paid')) return fail(res, 404, 'Completed order not found.');
      data.orderId = order.id.toString();
    }
    try {
      const event = await database.customerEvent.create({ data, select: { id: true, eventType: true, createdAt: true } });
      return res.status(201).json({ success: true, data: { id: event.id.toString(), event_type: event.eventType, created_at: event.createdAt.toISOString() } });
    } catch (error) {
      if (error?.code === 'P2002' && body.eventType === 'checkout_completed') {
        const existing = await database.customerEvent.findFirst({ where: { userId: req.user.id, eventType: 'checkout_completed', orderId: data.orderId }, select: { id: true, eventType: true, createdAt: true } }).catch(() => null);
        if (existing) return res.status(200).json({ success: true, data: { id: existing.id.toString(), event_type: existing.eventType, created_at: existing.createdAt.toISOString() } });
      }
      return fail(res, 500, 'Unable to record customer activity.');
    }
  }
  return { create };
}
