import { Prisma } from '@prisma/client';
import { createDeliveryService } from './delivery.service.js';

const MAX_BIGINT = 9223372036854775807n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function failure(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function parseOrderId(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) return null;
  const id = BigInt(value);
  return id <= MAX_BIGINT ? id : null;
}

function parsePositiveInteger(value, name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${name} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new TypeError(`${name} is outside the supported range.`);
  return parsed;
}

function partnerIdFromRequest(req) {
  return typeof req.user?.id === 'string' && UUID_PATTERN.test(req.user.id) ? req.user.id : null;
}

function serializeAssignment(assignment) {
  const order = assignment.order;
  return {
    assignment: {
      id: assignment.id,
      status: assignment.status,
      createdAt: assignment.createdAt.toISOString(),
      respondedAt: assignment.respondedAt?.toISOString() ?? null,
      acceptedAt: assignment.acceptedAt?.toISOString() ?? null,
      pickedUpAt: assignment.pickedUpAt?.toISOString() ?? null,
      deliveredAt: assignment.deliveredAt?.toISOString() ?? null,
    },
    order: {
      id: order.id.toString(),
      status: order.status,
      createdAt: order.createdAt.toISOString(),
      totalAmount: new Prisma.Decimal(order.totalAmount).toFixed(2),
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      isGroupOrder: order.householdId !== null,
      householdId: order.householdId?.toString() ?? null,
      householdName: order.householdName,
      deliveryAddress: order.deliveryAddressSnapshot,
      items: order.items.map((item) => {
        const unitPrice = new Prisma.Decimal(item.unitPrice);
        return {
          id: item.id.toString(),
          productId: item.productId?.toString() ?? null,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: unitPrice.toFixed(2),
          lineTotal: unitPrice.times(item.quantity).toFixed(2),
        };
      }),
    },
  };
}

export function createDeliveryController(database) {
  const service = createDeliveryService(database);

  async function listOrders(req, res) {
    const deliveryPartnerId = partnerIdFromRequest(req);
    if (!deliveryPartnerId) return failure(res, 401, 'Invalid authenticated Delivery Partner.');
    let page, limit;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = parsePositiveInteger(req.query.page, 'page', 1);
      limit = parsePositiveInteger(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
    } catch (error) {
      return failure(res, 400, error.message);
    }
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return failure(res, 400, 'page is outside the supported range.');
    try {
      const result = await service.listOrders({ deliveryPartnerId, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: result.assignments.map(serializeAssignment),
        pagination: { page, limit, total: result.total, totalPages: Math.ceil(result.total / limit) },
      });
    } catch {
      return failure(res, 500, 'Unable to fetch assigned orders.');
    }
  }

  async function listHistory(req, res) {
    const deliveryPartnerId = partnerIdFromRequest(req);
    if (!deliveryPartnerId) return failure(res, 401, 'Invalid authenticated Delivery Partner.');
    let page, limit;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = parsePositiveInteger(req.query.page, 'page', 1);
      limit = parsePositiveInteger(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
    } catch (error) {
      return failure(res, 400, error.message);
    }
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return failure(res, 400, 'page is outside the supported range.');
    try {
      const result = await service.listHistory({ deliveryPartnerId, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: result.assignments.map(serializeAssignment),
        pagination: { page, limit, total: result.total, totalPages: Math.ceil(result.total / limit) },
      });
    } catch {
      return failure(res, 500, 'Unable to fetch delivery history.');
    }
  }

  async function getOrder(req, res) {
    const deliveryPartnerId = partnerIdFromRequest(req);
    if (!deliveryPartnerId) return failure(res, 401, 'Invalid authenticated Delivery Partner.');
    const orderId = parseOrderId(req.params.id);
    if (!orderId) return failure(res, 400, 'A valid order ID is required.');
    try {
      const assignment = await service.getOrder({ orderId, deliveryPartnerId });
      if (!assignment) return failure(res, 404, 'Order not found for this Delivery Partner.');
      return res.status(200).json({ success: true, data: serializeAssignment(assignment) });
    } catch {
      return failure(res, 500, 'Unable to fetch assigned order.');
    }
  }

  async function accept(req, res) {
    return respondToAssignment(req, res, 'accept');
  }

  async function reject(req, res) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return failure(res, 400, 'A JSON object with a reason is required.');
    }
    const unexpected = Object.keys(body).find((field) => field !== 'reason');
    if (unexpected) return failure(res, 400, `Unsupported request field: ${unexpected}.`);
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 500) {
      return failure(res, 400, 'reason must be a non-empty string of at most 500 characters.');
    }
    return respondToAssignment(req, res, 'reject', body.reason.trim());
  }

  async function pickup(req, res) {
    return deliveryAction(req, res, 'pickup');
  }

  async function outForDelivery(req, res) {
    return deliveryAction(req, res, 'out_for_delivery');
  }

  async function deliver(req, res) {
    return deliveryAction(req, res, 'delivered');
  }

  async function deliveryAction(req, res, action) {
    if (req.body !== undefined && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length > 0)) {
      return failure(res, 400, 'This action does not accept request fields.');
    }
    const deliveryPartnerId = partnerIdFromRequest(req);
    if (!deliveryPartnerId) return failure(res, 401, 'Invalid authenticated Delivery Partner.');
    const orderId = parseOrderId(req.params.id);
    if (!orderId) return failure(res, 400, 'A valid order ID is required.');
    try {
      const result = action === 'pickup'
        ? await service.pickupOrder({ orderId, deliveryPartnerId })
        : await service.transitionOrder({
          orderId,
          deliveryPartnerId,
          actorUserId: deliveryPartnerId,
          targetStatus: action,
        });
      if (result.kind === 'missing') return failure(res, 404, 'Order not found for this Delivery Partner.');
      if (result.kind === 'ineligible') return failure(res, 409, 'Order is no longer assigned to this Delivery Partner or is not eligible for this action.');
      if (result.kind === 'conflict') {
        const messages = {
          assignment_not_accepted: 'The delivery assignment must be accepted first.',
          already_picked_up: 'The order has already been picked up.',
          pickup_required: 'The order must be picked up before it can go out for delivery.',
          already_delivered: 'The order has already been delivered.',
          assignment_changed: 'The delivery assignment changed; refresh and retry.',
          order_status: `Order status is ${result.currentStatus}; this action is not available.`,
        };
        return failure(res, 409, messages[result.reason] ?? 'The delivery state changed; refresh and retry.');
      }
      if (result.kind === 'picked_up') {
        return res.status(200).json({ success: true, data: {
          assignmentId: result.assignmentId,
          orderId: result.orderId.toString(),
          orderStatus: result.status,
          pickedUpAt: result.pickedUpAt.toISOString(),
        } });
      }
      return res.status(200).json({ success: true, data: {
        orderId: result.orderId.toString(),
        previousStatus: result.previousStatus,
        status: result.status,
        actorRole: 'DELIVERY_PARTNER',
        reason: result.reason,
        occurredAt: result.occurredAt.toISOString(),
      } });
    } catch {
      return failure(res, 500, 'Unable to update delivery status.');
    }
  }

  async function respondToAssignment(req, res, action, rejectionReason = null) {
    const deliveryPartnerId = partnerIdFromRequest(req);
    if (!deliveryPartnerId) return failure(res, 401, 'Invalid authenticated Delivery Partner.');
    if (action === 'accept' && req.body && (typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length > 0)) {
      return failure(res, 400, 'Accept does not accept request fields.');
    }
    const orderId = parseOrderId(req.params.id);
    if (!orderId) return failure(res, 400, 'A valid order ID is required.');
    try {
      const result = await service.respondToAssignment({ orderId, deliveryPartnerId, action, rejectionReason });
      if (result.kind === 'missing') return failure(res, 404, 'Order not found for this Delivery Partner.');
      if (result.kind === 'order_ineligible') return failure(res, 409, 'Order is no longer assigned to this Delivery Partner or is not eligible for response.');
      if (result.kind === 'conflict') return failure(res, 409, `Assignment is already ${result.currentStatus.toLowerCase()}.`);
      const assignment = result.assignment;
      return res.status(200).json({
        success: true,
        data: {
          assignmentId: assignment.id,
          orderId: assignment.orderId.toString(),
          status: assignment.status,
          orderStatus: result.orderStatus,
          respondedAt: assignment.respondedAt.toISOString(),
          ...(action === 'accept'
            ? { acceptedAt: assignment.acceptedAt.toISOString() }
            : { rejectionReason: assignment.rejectionReason }),
        },
      });
    } catch {
      return failure(res, 500, `Unable to ${action} delivery assignment.`);
    }
  }

  return { listOrders, listHistory, getOrder, accept, reject, pickup, outForDelivery, deliver };
}
