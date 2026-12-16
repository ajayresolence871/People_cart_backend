import { Prisma } from '@prisma/client';
import { createAdminOrderService } from './admin.order.service.js';

const MAX_BIGINT = 9223372036854775807n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 100;
const ORDER_STATUSES = new Set(['placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled']);
const PAYMENT_METHODS = new Set(['COD', 'razorpay']);

function failure(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function parsePositiveInteger(value, field, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${field} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new TypeError(`${field} is outside the supported range.`);
  return parsed;
}

function parseOrderId(value, field = 'Order ID') {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${field} must be a positive integer.`);
  const id = BigInt(value);
  if (id > MAX_BIGINT) throw new TypeError(`${field} is outside the supported range.`);
  return id;
}

function isValidCalendarDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseIsoDate(value, field) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be an ISO 8601 date or timestamp.`);
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    if (!isValidCalendarDate(Number(y), Number(m), Number(d))) throw new TypeError(`${field} is not a valid calendar date.`);
    return { date: new Date(`${value}T00:00:00.000Z`), dateOnly: true };
  }
  const timestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!timestamp) throw new TypeError(`${field} must be an ISO 8601 date or timestamp with timezone.`);
  const [, y, m, d, h, min, sec] = timestamp;
  if (!isValidCalendarDate(Number(y), Number(m), Number(d)) || Number(h) > 23 || Number(min) > 59 || Number(sec) > 59 || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} is not a valid ISO 8601 timestamp.`);
  }
  return { date: new Date(value), dateOnly: false };
}

function serializeCustomer(customer) {
  return customer ? { id: customer.id, full_name: customer.fullName, email: customer.email } : null;
}

function serializeDeliveryPartner(partner) {
  return partner ? { id: partner.id, full_name: partner.fullName } : null;
}

function serializeListOrder(order) {
  const itemCount = order.items.reduce((total, item) => total + item.quantity, 0);
  return {
    id: order.id.toString(),
    customer: serializeCustomer(order.customer),
    status: order.status,
    total_amount: order.totalAmount.toFixed(2),
    payment_method: order.paymentMethod,
    payment_status: order.paymentStatus,
    created_at: order.createdAt.toISOString(),
    item_count: itemCount,
    item_line_count: order.items.length,
    is_group_order: order.householdId !== null,
    household_id: order.householdId?.toString() ?? null,
    household_name: order.householdName,
    delivery_partner: serializeDeliveryPartner(order.deliveryPartner),
  };
}

function serializeDetailOrder(order) {
  return {
    ...serializeListOrder(order),
    delivery_address: order.deliveryAddressSnapshot,
    items: order.items.map((item) => {
      const unitPrice = new Prisma.Decimal(item.unitPrice);
      return {
        id: item.id.toString(),
        product_id: item.productId?.toString() ?? null,
        product_name: item.productName,
        quantity: item.quantity,
        unit_price: unitPrice.toFixed(2),
        line_total: unitPrice.times(item.quantity).toFixed(2),
      };
    }),
    gateway_references: order.razorpayCheckoutAttempt ? {
      razorpay_order_id: order.razorpayCheckoutAttempt.razorpayOrderId,
      razorpay_payment_id: order.razorpayCheckoutAttempt.razorpayPaymentId,
    } : null,
    status_history: (order.statusHistory ?? []).map((entry) => ({
      id: entry.id.toString(), previous_status: entry.previousStatus,
      new_status: entry.newStatus, actor_role: entry.actorRole,
      reason: entry.reason, created_at: entry.createdAt.toISOString(),
    })),
  };
}

export function createAdminOrderController(database) {
  const service = createAdminOrderService(database);

  async function list(req, res) {
    let page, limit, search, status, paymentMethod, start, end, searchOrderId;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit', 'q', 'status', 'paymentMethod', 'startDate', 'endDate'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = parsePositiveInteger(req.query.page, 'page', 1);
      limit = parsePositiveInteger(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
      search = req.query.q ?? '';
      if (typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) throw new TypeError(`q must be a string of at most ${MAX_SEARCH_LENGTH} characters.`);
      search = search.trim();
      if (/^\d+$/.test(search)) searchOrderId = parseOrderId(search, 'q order ID');
      if (req.query.status !== undefined) {
        if (typeof req.query.status !== 'string' || !ORDER_STATUSES.has(req.query.status)) throw new TypeError('status is not supported.');
        status = req.query.status;
      }
      if (req.query.paymentMethod !== undefined) {
        if (typeof req.query.paymentMethod !== 'string' || !PAYMENT_METHODS.has(req.query.paymentMethod)) throw new TypeError('paymentMethod is not supported.');
        paymentMethod = req.query.paymentMethod;
      }
      if (req.query.startDate !== undefined) start = parseIsoDate(req.query.startDate, 'startDate');
      if (req.query.endDate !== undefined) end = parseIsoDate(req.query.endDate, 'endDate');
      if (start && end) {
        const effectiveEnd = new Date(end.date);
        if (end.dateOnly) effectiveEnd.setUTCDate(effectiveEnd.getUTCDate() + 1);
        if (end.dateOnly ? start.date >= effectiveEnd : start.date > effectiveEnd) {
          throw new TypeError('startDate must be earlier than or equal to endDate.');
        }
      }
    } catch (exception) { return failure(res, 400, exception.message); }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return failure(res, 400, 'page is outside the supported range.');
    const and = [];
    if (search) {
      const searchAlternatives = [
        { customer: { is: { fullName: { contains: search, mode: 'insensitive' } } } },
        { customer: { is: { email: { contains: search, mode: 'insensitive' } } } },
        ...['tag', 'house_no', 'area', 'landmark', 'recipient_name', 'phone_number'].map((field) => ({
          deliveryAddressSnapshot: { path: [field], string_contains: search },
        })),
      ];
      if (searchOrderId !== undefined) searchAlternatives.push({ id: searchOrderId });
      and.push({ OR: searchAlternatives });
    }
    if (status) and.push({ status });
    if (paymentMethod) and.push({ paymentMethod });
    if (start || end) {
      const createdAt = {};
      if (start) createdAt.gte = start.date;
      if (end) {
        if (end.dateOnly) {
          const nextDay = new Date(end.date);
          nextDay.setUTCDate(nextDay.getUTCDate() + 1);
          createdAt.lt = nextDay;
        } else createdAt.lte = end.date;
      }
      and.push({ createdAt });
    }
    const where = and.length ? { AND: and } : {};

    try {
      const { total, orders } = await service.list({ where, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: orders.map(serializeListOrder),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch { return failure(res, 500, 'Unable to fetch orders.'); }
  }

  async function get(req, res) {
    let id;
    try { id = parseOrderId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }
    try {
      const order = await service.get(id);
      if (!order) return failure(res, 404, 'Order not found.');
      return res.status(200).json({ success: true, data: serializeDetailOrder(order) });
    } catch { return failure(res, 500, 'Unable to fetch order.'); }
  }

  async function updateStatus(req, res) {
    let id;
    try { id = parseOrderId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return failure(res, 400, 'A JSON object is required.');
    }
    const unexpected = Object.keys(body).find((field) => !['status', 'expectedStatus', 'reason'].includes(field));
    if (unexpected) return failure(res, 400, `Unsupported request field: ${unexpected}.`);
    if (!['status', 'expectedStatus', 'reason'].every((field) => Object.hasOwn(body, field))) {
      return failure(res, 400, 'status, expectedStatus, and reason are required.');
    }
    if (body.status !== 'preparing' || body.expectedStatus !== 'placed') {
      return failure(res, 409, 'Only the placed to preparing transition is allowed.');
    }
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 500) {
      return failure(res, 400, 'reason must be a non-empty string of at most 500 characters.');
    }
    if (typeof req.user?.id !== 'string' || req.user.role !== 'ADMIN') {
      return failure(res, 401, 'A validated Admin account is required.');
    }

    try {
      const result = await service.transitionToPreparing({
        id,
        expectedStatus: body.expectedStatus,
        reason: body.reason.trim(),
        actorUserId: req.user.id,
        actorRole: req.user.role,
      });
      if (result.kind === 'missing') return failure(res, 404, 'Order not found.');
      if (result.kind === 'conflict') {
        return failure(res, 409, `Order status is ${result.currentStatus}; expected placed.`);
      }
      return res.status(200).json({
        success: true,
        data: {
          orderId: result.order.id.toString(),
          status: result.order.status,
          paymentMethod: result.order.paymentMethod,
          paymentStatus: result.order.paymentStatus,
          totalAmount: result.order.totalAmount.toFixed(2),
          createdAt: result.order.createdAt.toISOString(),
          isGroupOrder: result.order.householdId !== null,
          householdId: result.order.householdId?.toString() ?? null,
          householdName: result.order.householdName,
          history: {
            id: result.history.id.toString(),
            previousStatus: body.expectedStatus,
            newStatus: 'preparing',
            actorUserId: req.user.id,
            actorRole: req.user.role,
            reason: body.reason.trim(),
            createdAt: result.history.createdAt.toISOString(),
          },
        },
      });
    } catch {
      return failure(res, 500, 'Unable to update order status.');
    }
  }

  async function assignDeliveryPartner(req, res) {
    let id;
    try { id = parseOrderId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return failure(res, 400, 'A JSON object is required.');
    }
    const unexpected = Object.keys(body).find((field) => !['deliveryPartnerId', 'expectedStatus'].includes(field));
    if (unexpected) return failure(res, 400, `Unsupported request field: ${unexpected}.`);
    if (!Object.hasOwn(body, 'deliveryPartnerId') || !Object.hasOwn(body, 'expectedStatus')) {
      return failure(res, 400, 'deliveryPartnerId and expectedStatus are required.');
    }
    if (typeof body.deliveryPartnerId !== 'string' || !UUID_PATTERN.test(body.deliveryPartnerId)) {
      return failure(res, 400, 'deliveryPartnerId must be a valid user UUID.');
    }
    if (typeof body.expectedStatus !== 'string') {
      return failure(res, 400, 'expectedStatus must be a string.');
    }
    if (body.expectedStatus !== 'preparing') {
      return failure(res, 409, 'Delivery partners can only be assigned to preparing orders.');
    }
    if (typeof req.user?.id !== 'string' || req.user.role !== 'ADMIN') {
      return failure(res, 401, 'A validated Admin account is required.');
    }

    try {
      const result = await service.assignDeliveryPartner({
        id,
        deliveryPartnerId: body.deliveryPartnerId,
        adminUserId: req.user.id,
      });
      if (result.kind === 'missing_order') return failure(res, 404, 'Order not found.');
      if (result.kind === 'missing_partner') return failure(res, 404, 'Delivery Partner not found.');
      if (result.kind === 'partner_wrong_role') return failure(res, 422, 'The selected account is not a Delivery Partner.');
      if (result.kind === 'partner_inactive') return failure(res, 409, 'The selected Delivery Partner account is inactive.');
      if (result.kind === 'order_not_preparing') return failure(res, 409, `Order status is ${result.currentStatus}; expected preparing.`);
      if (result.kind === 'already_assigned' || result.kind === 'active_assignment_exists') {
        return failure(res, 409, 'This order already has an assigned Delivery Partner.');
      }
      if (result.kind !== 'assigned') return failure(res, 409, 'Order assignment state changed; refresh and retry.');

      return res.status(201).json({
        success: true,
        data: {
          assignment: {
            id: result.assignment.id,
            orderId: result.assignment.orderId.toString(),
            status: result.assignment.status,
            createdAt: result.assignment.createdAt.toISOString(),
          },
          order: { id: result.assignment.orderId.toString(), status: result.orderStatus },
          deliveryPartner: {
            id: result.partner.id,
            fullName: result.partner.fullName,
          },
          assignedBy: req.user.id,
        },
      });
    } catch {
      return failure(res, 500, 'Unable to assign Delivery Partner.');
    }
  }

  return { list, get, updateStatus, assignDeliveryPartner };
}
