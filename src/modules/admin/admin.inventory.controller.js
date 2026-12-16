import { createAdminInventoryService } from './admin.inventory.service.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_INT = 2147483647;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
const MAX_REASON_LENGTH = 500;

function failure(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function parseProductId(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError('Product ID must be a positive integer.');
  }
  const parsed = BigInt(value);
  if (parsed > MAX_BIGINT) throw new TypeError('Product ID is outside the supported range.');
  return parsed;
}

function parsePage(value, field, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${field} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new TypeError(`${field} is outside the supported range.`);
  return parsed;
}

function serializeAdjustment(adjustment) {
  return {
    id: adjustment.id,
    product_id: adjustment.productId.toString(),
    admin: { id: adjustment.admin.id, name: adjustment.admin.fullName },
    previous_stock_quantity: adjustment.previousStockQuantity,
    new_stock_quantity: adjustment.newStockQuantity,
    quantity_difference: adjustment.quantityDifference,
    reason: adjustment.reason,
    created_at: adjustment.createdAt.toISOString(),
  };
}

export function createAdminInventoryController(database) {
  const service = createAdminInventoryService(database);

  async function adjustStock(req, res) {
    let productId;
    try { productId = parseProductId(req.params.id); }
    catch (exception) { return failure(res, 400, exception.message); }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return failure(res, 400, 'An inventory adjustment object is required.');
    const keys = Object.keys(body);
    const unknown = keys.find((key) => !['type', 'quantity', 'reason'].includes(key));
    if (unknown) return failure(res, 400, `Unsupported adjustment field: ${unknown}.`);
    if (keys.length !== 3 || !Object.hasOwn(body, 'type') || !Object.hasOwn(body, 'quantity') || !Object.hasOwn(body, 'reason')) {
      return failure(res, 400, 'type, quantity, and reason are required.');
    }
    if (body.type !== 'INCREASE' && body.type !== 'DECREASE') return failure(res, 400, 'type must be INCREASE or DECREASE.');
    if (!Number.isSafeInteger(body.quantity) || body.quantity <= 0 || body.quantity > MAX_INT) {
      return failure(res, 400, 'quantity must be a positive integer.');
    }
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > MAX_REASON_LENGTH) {
      return failure(res, 400, `reason is required and must be at most ${MAX_REASON_LENGTH} characters.`);
    }

    try {
      const result = await service.adjustStock({
        productId,
        adminUserId: req.user.id,
        type: body.type,
        quantity: body.quantity,
        reason: body.reason.trim(),
      });
      if (!result) return failure(res, 404, 'Product not found.');
      return res.status(201).json({
        success: true,
        data: {
          stock_quantity: result.stockQuantity,
          adjustment: {
            id: result.adjustment.id,
            product_id: result.adjustment.productId.toString(),
            admin_id: result.adjustment.adminUserId,
            previous_stock_quantity: result.adjustment.previousStockQuantity,
            new_stock_quantity: result.adjustment.newStockQuantity,
            quantity_difference: result.adjustment.quantityDifference,
            reason: result.adjustment.reason,
            created_at: result.adjustment.createdAt.toISOString(),
          },
        },
      });
    } catch (exception) {
      if (exception?.code === 'ADMIN_INSUFFICIENT_STOCK') return failure(res, 409, 'Insufficient stock for this decrease.');
      if (exception?.code === 'ADMIN_STOCK_OVERFLOW') return failure(res, 400, 'Stock quantity exceeds the supported range.');
      if (exception?.code === 'ADMIN_STOCK_CONFLICT') return failure(res, 409, 'Stock changed during the adjustment. Refresh and retry.');
      return failure(res, 500, 'Unable to adjust inventory.');
    }
  }

  async function listHistory(req, res) {
    let productId, page, limit;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      productId = parseProductId(req.params.id);
      page = parsePage(req.query.page, 'page', 1);
      limit = parsePage(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
    } catch (exception) { return failure(res, 400, exception.message); }
    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return failure(res, 400, 'page is outside the supported range.');

    try {
      const product = await database.product.findUnique({ where: { id: productId }, select: { id: true } });
      if (!product) return failure(res, 404, 'Product not found.');
      const { total, adjustments } = await service.listAdjustments({ productId, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: adjustments.map(serializeAdjustment),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch { return failure(res, 500, 'Unable to fetch inventory history.'); }
  }

  return { adjustStock, listHistory };
}
