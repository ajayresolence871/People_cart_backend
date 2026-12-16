import { Prisma } from '@prisma/client';
import prisma from '../../config/database.js';

const STATUSES = ['placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'];

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function parseDate(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw new TypeError(`${name} must be an ISO timestamp with timezone.`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError(`${name} is invalid.`);
  return parsed;
}

function parsePage(req) {
  const { from, to } = req.query;
  const start = parseDate(from, 'from');
  const end = parseDate(to, 'to');
  if (end <= start || end.getTime() - start.getTime() > 366 * 86400000) {
    throw new TypeError('Date range must be positive and no longer than 366 days.');
  }
  const timezoneOffsetMinutes = req.query.timezoneOffsetMinutes === undefined ? 0 : Number(req.query.timezoneOffsetMinutes);
  if (!Number.isInteger(timezoneOffsetMinutes) || Math.abs(timezoneOffsetMinutes) > 840) {
    throw new TypeError('timezoneOffsetMinutes is invalid.');
  }
  return { start, end, timezoneOffsetMinutes };
}

export function createAdminOperationsController(database = prisma) {
  async function dashboardSummary(req, res) {
    let range;
    try { range = parsePage(req); } catch (error) { return fail(res, 400, error.message); }
    let todayStart, todayEnd;
    try {
      todayStart = parseDate(req.query.dayStart ?? req.query.from, 'dayStart');
      todayEnd = parseDate(req.query.dayEnd ?? req.query.to, 'dayEnd');
      if (todayEnd <= todayStart || todayEnd.getTime() - todayStart.getTime() > 26 * 3600000) throw new TypeError('Dashboard day range is invalid.');
    } catch (error) { return fail(res, 400, error.message); }
    try {
      const [totalOrders, counts, todayOrders, trend] = await Promise.all([
        database.order.count(),
        Promise.all(STATUSES.map(async (status) => [status, await database.order.count({ where: { status } })])),
        database.order.findMany({
          where: { createdAt: { gte: todayStart, lt: todayEnd } },
          select: { totalAmount: true, status: true },
        }),
        database.$queryRaw`
          SELECT to_char((created_at + make_interval(mins => ${range.timezoneOffsetMinutes}))::date, 'YYYY-MM-DD') AS day,
                 count(*)::int AS count
          FROM public.orders
          WHERE created_at >= ${range.start} AND created_at < ${range.end}
          GROUP BY 1
        `,
      ]);
      const daily = new Map(trend.map((row) => [row.day, Number(row.count)]));
      const value = todayOrders.reduce((sum, order) => order.status === 'cancelled' ? sum : sum.plus(order.totalAmount), new Prisma.Decimal(0));
      return res.json({ success: true, data: {
        total_orders: totalOrders,
        orders_today: todayOrders.length,
        orders_by_status: Object.fromEntries(counts),
        non_cancelled_order_value_today: value.toFixed(2),
        daily_order_counts: [...daily].map(([date, count]) => ({ date, count })),
      } });
    } catch (error) {
      console.error('Dashboard summary failed.', { name: error?.name, code: error?.code, message: error?.message });
      return fail(res, 500, 'Unable to load dashboard summary.');
    }
  }

  async function recentOrders(req, res) {
    try {
      const orders = await database.order.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 3,
        select: { id: true, createdAt: true, totalAmount: true, status: true },
      });
      return res.json({ success: true, data: orders.map((order) => ({
        id: order.id.toString(), created_at: order.createdAt.toISOString(),
        total_amount: order.totalAmount.toFixed(2), status: order.status,
      })) });
    } catch { return fail(res, 500, 'Unable to load recent orders.'); }
  }

  async function deliveryPartners(_req, res) {
    try {
      const partners = await database.user.findMany({
        where: { role: 'DELIVERY_PARTNER', isActive: true },
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
        select: { id: true, fullName: true },
      });
      return res.json({ success: true, data: partners.map((p) => ({ id: p.id, full_name: p.fullName })) });
    } catch { return fail(res, 500, 'Unable to load Delivery Partners.'); }
  }

  async function deliveryOrders(_req, res) {
    try {
      const orders = await database.order.findMany({
        where: { status: { in: ['placed', 'preparing', 'out_for_delivery'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true, status: true, createdAt: true, totalAmount: true, paymentMethod: true, paymentStatus: true,
          assignedDeliveryPartnerId: true, deliveryAddressSnapshot: true,
          customer: { select: { fullName: true } },
          deliveryPartner: { select: { fullName: true } },
          items: { orderBy: { id: 'asc' }, select: { productId: true, productName: true, quantity: true, unitPrice: true } },
        },
      });
      return res.json({ success: true, data: orders.map((o) => ({
        order_id: o.id.toString(), status: o.status, created_at: o.createdAt.toISOString(),
        total_amount: o.totalAmount.toFixed(2), payment_method: o.paymentMethod, payment_status: o.paymentStatus,
        assigned_delivery_partner_id: o.assignedDeliveryPartnerId,
        assigned_partner_name: o.deliveryPartner?.fullName ?? null,
        customer_name: o.customer.fullName,
        delivery_address_snapshot: o.deliveryAddressSnapshot,
        items: o.items.map((item) => ({ product_id: item.productId?.toString() ?? null, product_name: item.productName, quantity: item.quantity, unit_price: item.unitPrice.toFixed(2) })),
      })) });
    } catch { return fail(res, 500, 'Unable to load delivery orders.'); }
  }

  async function customerBehavior(req, res) {
    let range;
    try { range = parsePage(req); } catch (error) { return fail(res, 400, error.message); }
    const where = { createdAt: { gte: range.start, lt: range.end } };
    try {
      const [typeRows, viewRows, addRows, searchRows, zeroSearchRows, hourlyRows, zeroResults] = await Promise.all([
        database.customerEvent.groupBy({ by: ['eventType'], where, _count: { _all: true } }),
        database.customerEvent.groupBy({ by: ['productId'], where: { ...where, eventType: 'product_view', productId: { not: null } }, _count: { _all: true }, orderBy: { _count: { productId: 'desc' } }, take: 10 }),
        database.customerEvent.groupBy({ by: ['productId'], where: { ...where, eventType: 'add_to_cart', productId: { not: null } }, _count: { _all: true }, orderBy: { _count: { productId: 'desc' } }, take: 10 }),
        database.customerEvent.groupBy({ by: ['searchTerm'], where: { ...where, eventType: 'search', searchTerm: { not: null } }, _count: { _all: true }, orderBy: { _count: { searchTerm: 'desc' } }, take: 10 }),
        database.customerEvent.groupBy({ by: ['searchTerm'], where: { ...where, eventType: 'search', resultsCount: 0, searchTerm: { not: null } }, _count: { _all: true }, orderBy: { _count: { searchTerm: 'desc' } }, take: 10 }),
        database.$queryRaw`
          SELECT extract(hour from (created_at + make_interval(mins => ${range.timezoneOffsetMinutes})))::int AS hour,
                 count(*)::int AS count FROM public.customer_events
          WHERE created_at >= ${range.start} AND created_at < ${range.end}
          GROUP BY 1
        `,
        database.customerEvent.count({ where: { ...where, eventType: 'search', resultsCount: 0 } }),
      ]);
      const counts = Object.fromEntries(typeRows.map((row) => [row.eventType, row._count._all]));
      const views = counts.product_view ?? 0;
      const adds = counts.add_to_cart ?? 0;
      const searches = counts.search ?? 0;
      const checkouts = counts.checkout_completed ?? 0;
      const ids = [...new Set([...viewRows, ...addRows].map((row) => row.productId).filter(Boolean))];
      const products = ids.length ? await database.product.findMany({ where: { id: { in: ids.map((id) => BigInt(id)) } }, select: { id: true, name: true, imageUrl: true } }) : [];
      const productMap = new Map(products.map((p) => [p.id.toString(), p]));
      const metric = (row) => {
        const id = String(row.productId);
        const p = productMap.get(id);
        return { product_id: id, name: p?.name ?? `Product ${id}`, count: row._count._all,
          views: viewRows.find((r) => String(r.productId) === id)?._count._all ?? 0,
          additions: addRows.find((r) => String(r.productId) === id)?._count._all ?? 0, image_url: p?.imageUrl ?? null };
      };
      return res.json({ success: true, data: {
        product_views: views, add_to_cart_events: adds, searches, completed_orders: checkouts,
        zero_result_searches: zeroResults,
        most_viewed_products: viewRows.map(metric), most_added_products: addRows.map(metric),
        top_search_terms: searchRows.filter((r) => r.searchTerm).map((r) => ({ term: r.searchTerm, count: r._count._all })),
        zero_result_search_terms: zeroSearchRows.filter((r) => r.searchTerm).map((r) => ({ term: r.searchTerm, count: r._count._all })),
        activity_by_hour: Object.fromEntries(hourlyRows.map((r) => [String(r.hour), Number(r.count)])),
        from: range.start.toISOString(), to: range.end.toISOString(),
      } });
    } catch (error) {
      console.error('Customer behavior analytics failed.', { name: error?.name, code: error?.code });
      return fail(res, 500, 'Unable to load customer behavior analytics.');
    }
  }

  return { dashboardSummary, recentOrders, deliveryPartners, deliveryOrders, customerBehavior };
}
