import { Prisma } from '@prisma/client';
import { createAdminService } from './admin.service.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
const MAX_SEARCH_LENGTH = 100;
const PRODUCT_FIELDS = new Set([
  'name', 'description', 'price', 'imageUrl', 'categoryId', 'stockQuantity',
  'maxPurchaseQuantity', 'isAvailable',
]);

function positiveBigInt(value, field) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${field} must be a positive integer.`);
    value = String(value);
  }
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError(`${field} must be a positive integer.`);
  }
  const result = BigInt(value);
  if (result > MAX_BIGINT) throw new TypeError(`${field} is outside the supported range.`);
  return result;
}

function pageNumber(value, field, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError(`${field} must be a positive integer.`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum) throw new TypeError(`${field} is outside the supported range.`);
  return number;
}

function serializeProduct(product) {
  return {
    id: product.id.toString(),
    name: product.name,
    description: product.description,
    price: Number(product.price),
    image_url: product.imageUrl,
    category_id: product.categoryId?.toString() ?? null,
    stock_quantity: product.stockQuantity,
    max_purchase_quantity: product.maxPurchaseQuantity ?? null,
    is_available: product.isAvailable,
    created_at: product.createdAt.toISOString(),
  };
}

function serializeDetailedProduct(product) {
  return {
    ...serializeProduct(product),
    category: product.category ? {
      id: product.category.id.toString(),
      name: product.category.name,
      image_url: product.category.imageUrl,
      is_active: product.category.isActive,
    } : null,
  };
}

function validateProductPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('A product object is required.');
  const keys = Object.keys(body);
  if (keys.length === 0) throw new TypeError('At least one product field must be supplied.');
  const unknown = keys.find((key) => !PRODUCT_FIELDS.has(key));
  if (unknown) throw new TypeError(`Unsupported product field: ${unknown}.`);
  const data = {};

  if (Object.hasOwn(body, 'name')) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new TypeError('name must be a non-empty string.');
    if (body.name.trim().length > 255) throw new TypeError('name must be 255 characters or fewer.');
    data.name = body.name.trim();
  }
  if (Object.hasOwn(body, 'price')) {
    if (!['string', 'number'].includes(typeof body.price)) throw new TypeError('price must be a positive decimal amount.');
    const priceText = String(body.price);
    if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(priceText)) throw new TypeError('price must be a positive amount with at most two decimal places.');
    const price = new Prisma.Decimal(priceText);
    if (!price.isFinite() || !price.greaterThan(0)) throw new TypeError('price must be greater than zero.');
    data.price = price;
  }
  if (Object.hasOwn(body, 'description')) {
    if (body.description !== null && typeof body.description !== 'string') throw new TypeError('description must be a string or null.');
    data.description = body.description;
  }
  if (Object.hasOwn(body, 'imageUrl')) {
    if (body.imageUrl !== null && typeof body.imageUrl !== 'string') throw new TypeError('imageUrl must be a URL or null.');
    if (typeof body.imageUrl === 'string') {
      let url;
      try { url = new URL(body.imageUrl); } catch { throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.');
      data.imageUrl = url.toString();
    } else data.imageUrl = null;
  }
  if (Object.hasOwn(body, 'categoryId')) data.categoryId = body.categoryId === null ? null : positiveBigInt(body.categoryId, 'categoryId');
  if (Object.hasOwn(body, 'stockQuantity')) {
    if (!Number.isSafeInteger(body.stockQuantity) || body.stockQuantity < 0 || body.stockQuantity > 2147483647) {
      throw new TypeError('stockQuantity must be a non-negative integer.');
    }
    data.stockQuantity = body.stockQuantity;
  }
  if (Object.hasOwn(body, 'maxPurchaseQuantity')) {
    if (body.maxPurchaseQuantity !== null &&
        (!Number.isSafeInteger(body.maxPurchaseQuantity) || body.maxPurchaseQuantity < 1 || body.maxPurchaseQuantity > 2147483647)) {
      throw new TypeError('maxPurchaseQuantity must be a positive integer or null.');
    }
    data.maxPurchaseQuantity = body.maxPurchaseQuantity;
  }
  if (Object.hasOwn(body, 'isAvailable')) {
    if (typeof body.isAvailable !== 'boolean') throw new TypeError('isAvailable must be a boolean.');
    data.isAvailable = body.isAvailable;
  }
  return data;
}

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

export function createAdminController(database) {
  const service = createAdminService(database);

  async function listProducts(req, res) {
    let page, limit, categoryId, search, availability;
    try {
      const unsupported = Object.keys(req.query).find((key) => !['page', 'limit', 'categoryId', 'q', 'isAvailable'].includes(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = pageNumber(req.query.page, 'page', 1);
      limit = pageNumber(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
      if (req.query.categoryId !== undefined) categoryId = positiveBigInt(req.query.categoryId, 'categoryId');
      search = req.query.q ?? '';
      if (typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) {
        throw new TypeError(`q must be a string of at most ${MAX_SEARCH_LENGTH} characters.`);
      }
      search = search.trim();
      if (req.query.isAvailable !== undefined) {
        if (req.query.isAvailable !== 'true' && req.query.isAvailable !== 'false') {
          throw new TypeError('isAvailable must be true or false.');
        }
        availability = req.query.isAvailable === 'true';
      }
    } catch (error) {
      return fail(res, 400, error.message);
    }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return fail(res, 400, 'page is outside the supported range.');
    const where = {
      ...(categoryId === undefined ? {} : { categoryId }),
      ...(search ? { name: { contains: search, mode: 'insensitive' } } : {}),
      ...(availability === undefined ? {} : { isAvailable: availability }),
    };

    try {
      const { total, products } = await service.listProducts({ where, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: products.map(serializeProduct),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch {
      return fail(res, 500, 'Unable to fetch products.');
    }
  }

  async function createProduct(req, res) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'A product object is required.');
    const unknown = Object.keys(body).filter((key) => !PRODUCT_FIELDS.has(key));
    if (unknown.length) return fail(res, 400, `Unsupported product field: ${unknown[0]}.`);

    let data;
    try {
      if (typeof body.name !== 'string' || !body.name.trim()) throw new TypeError('name is required.');
      if (body.name.trim().length > 255) throw new TypeError('name must be 255 characters or fewer.');
      if (body.price === undefined || !['string', 'number'].includes(typeof body.price)) throw new TypeError('price must be a positive decimal amount.');
      const priceText = String(body.price);
      if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(priceText)) throw new TypeError('price must be a positive amount with at most two decimal places.');
      const price = new Prisma.Decimal(priceText);
      if (!price.isFinite() || !price.greaterThan(0)) throw new TypeError('price must be greater than zero.');

      data = { name: body.name.trim(), price };
      if (body.description !== undefined) {
        if (body.description !== null && typeof body.description !== 'string') throw new TypeError('description must be a string or null.');
        data.description = body.description;
      }
      if (body.imageUrl !== undefined) {
        if (body.imageUrl !== null && typeof body.imageUrl !== 'string') throw new TypeError('imageUrl must be a URL or null.');
        if (typeof body.imageUrl === 'string') {
          let url;
          try { url = new URL(body.imageUrl); } catch { throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.'); }
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.');
          data.imageUrl = url.toString();
        } else data.imageUrl = null;
      }
      if (body.categoryId !== undefined) data.categoryId = body.categoryId === null ? null : positiveBigInt(body.categoryId, 'categoryId');
      if (body.stockQuantity !== undefined) {
        if (!Number.isSafeInteger(body.stockQuantity) || body.stockQuantity < 0 || body.stockQuantity > 2147483647) {
          throw new TypeError('stockQuantity must be a non-negative integer.');
        }
        data.stockQuantity = body.stockQuantity;
      }
      if (body.maxPurchaseQuantity !== undefined) {
        if (body.maxPurchaseQuantity !== null &&
            (!Number.isSafeInteger(body.maxPurchaseQuantity) || body.maxPurchaseQuantity < 1 || body.maxPurchaseQuantity > 2147483647)) {
          throw new TypeError('maxPurchaseQuantity must be a positive integer or null.');
        }
        data.maxPurchaseQuantity = body.maxPurchaseQuantity;
      }
      if (body.isAvailable !== undefined) {
        if (typeof body.isAvailable !== 'boolean') throw new TypeError('isAvailable must be a boolean.');
        data.isAvailable = body.isAvailable;
      } else data.isAvailable = true;
    } catch (error) {
      return fail(res, 400, error.message);
    }

    try {
      if (data.categoryId !== undefined && data.categoryId !== null) {
        const category = await service.findCategory(data.categoryId);
        if (!category) return fail(res, 404, 'Category not found.');
        if (!category.isActive) return fail(res, 400, 'Products can only be created in an active category.');
      }
      const product = await service.createProduct(data);
      return res.status(201).json({ success: true, data: serializeProduct(product) });
    } catch (error) {
      if (error?.code === 'P2003') return fail(res, 400, 'The selected category is no longer available.');
      return fail(res, 500, 'Unable to create product.');
    }
  }

  async function getProduct(req, res) {
    let id;
    try { id = positiveBigInt(req.params.id, 'Product ID'); }
    catch (error) { return fail(res, 400, error.message); }
    try {
      const product = await service.getProduct(id);
      if (!product) return fail(res, 404, 'Product not found.');
      return res.status(200).json({ success: true, data: serializeDetailedProduct(product) });
    } catch {
      return fail(res, 500, 'Unable to fetch product.');
    }
  }

  async function patchProduct(req, res) {
    let id, data;
    try {
      id = positiveBigInt(req.params.id, 'Product ID');
      data = validateProductPatch(req.body);
    } catch (error) { return fail(res, 400, error.message); }
    try {
      if (data.categoryId !== undefined && data.categoryId !== null) {
        const category = await service.findCategory(data.categoryId);
        if (!category) return fail(res, 404, 'Category not found.');
        if (!category.isActive) return fail(res, 400, 'Products can only be assigned to an active category.');
      }
      const product = await service.updateProduct(id, data);
      if (!product) return fail(res, 404, 'Product not found.');
      return res.status(200).json({ success: true, data: serializeDetailedProduct(product) });
    } catch (error) {
      if (error?.code === 'ADMIN_STOCK_CONFLICT') return fail(res, 409, 'Product stock changed during the update. Refresh and retry.');
      if (error?.code === 'P2003') return fail(res, 400, 'The selected category is no longer available.');
      return fail(res, 500, 'Unable to update product.');
    }
  }

  async function patchAvailability(req, res) {
    let id;
    try { id = positiveBigInt(req.params.id, 'Product ID'); }
    catch (error) { return fail(res, 400, error.message); }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'isAvailable')) {
      return fail(res, 400, 'Only the isAvailable field is accepted.');
    }
    if (typeof body.isAvailable !== 'boolean') return fail(res, 400, 'isAvailable must be a boolean.');
    try {
      const product = await service.updateAvailability(id, body.isAvailable);
      if (!product) return fail(res, 404, 'Product not found.');
      return res.status(200).json({ success: true, data: serializeDetailedProduct(product) });
    } catch {
      return fail(res, 500, 'Unable to update product availability.');
    }
  }

  return { listProducts, createProduct, getProduct, patchProduct, patchAvailability };
}
