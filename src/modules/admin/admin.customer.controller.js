import { createAdminCustomerService } from './admin.customer.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 100;
const MAX_REASON_LENGTH = 500;

function failure(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function parsePage(value, field, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${field} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new TypeError(`${field} is outside the supported range.`);
  return parsed;
}

function parseId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new TypeError('Customer ID must be a valid UUID.');
  return value;
}

function serializeCustomer(customer) {
  return {
    id: customer.id,
    full_name: customer.fullName,
    email: customer.email,
    is_active: customer.isActive,
    created_at: customer.createdAt.toISOString(),
    order_count: customer._count.orders,
  };
}

function serializeCustomerDetails(customer) {
  return {
    ...serializeCustomer(customer),
    role: customer.role,
    updated_at: customer.updatedAt.toISOString(),
    addresses: customer.addresses.map((address) => ({
      id: address.id,
      tag: address.tag,
      house_no: address.houseNo,
      area: address.area,
      landmark: address.landmark,
      recipient_name: address.recipientName,
      phone_number: address.phoneNumber,
      is_default: address.isDefault,
      created_at: address.createdAt.toISOString(),
    })),
  };
}

export function createAdminCustomerController(database) {
  const service = createAdminCustomerService(database);

  async function list(req, res) {
    let page, limit, search;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit', 'q'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = parsePage(req.query.page, 'page', 1);
      limit = parsePage(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
      search = req.query.q ?? '';
      if (typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) throw new TypeError(`q must be a string of at most ${MAX_SEARCH_LENGTH} characters.`);
      search = search.trim();
    } catch (exception) { return failure(res, 400, exception.message); }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return failure(res, 400, 'page is outside the supported range.');
    const where = {
      role: 'CUSTOMER',
      ...(search ? {
        OR: [
          { fullName: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { addresses: { some: { phoneNumber: { contains: search, mode: 'insensitive' } } } },
        ],
      } : {}),
    };

    try {
      const { total, customers } = await service.list({ where, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: customers.map(serializeCustomer),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch { return failure(res, 500, 'Unable to fetch customers.'); }
  }

  async function get(req, res) {
    let id;
    try { id = parseId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }
    try {
      const customer = await service.get(id);
      if (!customer) return failure(res, 404, 'Customer not found.');
      return res.status(200).json({ success: true, data: serializeCustomerDetails(customer) });
    } catch { return failure(res, 500, 'Unable to fetch customer.'); }
  }

  async function updateStatus(req, res) {
    let customerId;
    try { customerId = parseId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return failure(res, 400, 'A customer status object is required.');
    const keys = Object.keys(body);
    const unsupported = keys.find((key) => !['isActive', 'reason'].includes(key));
    if (unsupported) return failure(res, 400, `Unsupported status field: ${unsupported}.`);
    if (keys.length !== 2 || !Object.hasOwn(body, 'isActive') || !Object.hasOwn(body, 'reason')) {
      return failure(res, 400, 'isActive and reason are required.');
    }
    if (typeof body.isActive !== 'boolean') return failure(res, 400, 'isActive must be a boolean.');
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > MAX_REASON_LENGTH) {
      return failure(res, 400, `reason is required and must be at most ${MAX_REASON_LENGTH} characters.`);
    }
    if (customerId === req.user.id && body.isActive === false) return failure(res, 403, 'Admins cannot deactivate their own account.');

    try {
      const result = await service.updateStatus({
        customerId,
        adminUserId: req.user.id,
        isActive: body.isActive,
        reason: body.reason.trim(),
      });
      if (!result) return failure(res, 404, 'Customer not found.');
      return res.status(200).json({
        success: true,
        data: {
          customer: serializeCustomer(result.customer),
          changed: result.changed,
          status_change: result.statusChange ? {
            id: result.statusChange.id,
            previous_is_active: result.statusChange.previousIsActive,
            new_is_active: result.statusChange.newIsActive,
            reason: result.statusChange.reason,
            created_at: result.statusChange.createdAt.toISOString(),
          } : null,
        },
      });
    } catch (exception) {
      if (exception?.code === 'ADMIN_CUSTOMER_STATUS_CONFLICT') return failure(res, 409, 'Customer status changed concurrently. Refresh and retry.');
      return failure(res, 500, 'Unable to update customer status.');
    }
  }

  return { list, get, updateStatus };
}
