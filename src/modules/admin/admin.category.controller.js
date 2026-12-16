import { createAdminCategoryService } from './admin.category.service.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 100;
const DEFAULT_LIMIT = 20;
const LIST_QUERY_FIELDS = new Set(['page', 'limit', 'q']);
const CREATE_FIELDS = new Set(['name', 'imageUrl', 'isActive']);
const UPDATE_FIELDS = new Set(['name', 'imageUrl']);

function error(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function categoryId(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError('Category ID must be a positive integer.');
  }
  const id = BigInt(value);
  if (id > MAX_BIGINT) throw new TypeError('Category ID is outside the supported range.');
  return id;
}

function pageNumber(value, field, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) throw new TypeError(`${field} must be a positive integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) throw new TypeError(`${field} is outside the supported range.`);
  return parsed;
}

function serialize(category) {
  return {
    id: category.id.toString(),
    name: category.name,
    image_url: category.imageUrl,
    created_at: category.createdAt.toISOString(),
    is_active: category.isActive,
  };
}

function imageUrl(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError('imageUrl must be an HTTP or HTTPS URL or null.');
  let url;
  try { url = new URL(value); } catch { throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('imageUrl must be a valid HTTP or HTTPS URL.');
  }
  return url.toString();
}

function validateBody(body, allowedFields, { create = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('A category object is required.');
  const keys = Object.keys(body);
  if (keys.length === 0) throw new TypeError(create ? 'A category name is required.' : 'At least one category field must be supplied.');
  const unsupported = keys.find((key) => !allowedFields.has(key));
  if (unsupported) throw new TypeError(`Unsupported category field: ${unsupported}.`);
  const data = {};
  if (Object.hasOwn(body, 'name')) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new TypeError('name must be a non-empty string.');
    data.name = body.name.trim();
  } else if (create) throw new TypeError('name is required.');
  if (Object.hasOwn(body, 'imageUrl')) data.imageUrl = imageUrl(body.imageUrl);
  if (Object.hasOwn(body, 'isActive')) {
    if (!create || typeof body.isActive !== 'boolean') throw new TypeError('isActive must be a boolean and is only accepted during creation.');
    data.isActive = body.isActive;
  }
  if (create && !Object.hasOwn(data, 'isActive')) data.isActive = true;
  return data;
}

export function createAdminCategoryController(database) {
  const service = createAdminCategoryService(database);

  async function list(req, res) {
    let page, limit, search;
    try {
      const unsupported = Object.keys(req.query).find((key) => !LIST_QUERY_FIELDS.has(key));
      if (unsupported) throw new TypeError(`Unsupported query parameter: ${unsupported}.`);
      page = pageNumber(req.query.page, 'page', 1);
      limit = pageNumber(req.query.limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
      search = req.query.q ?? '';
      if (typeof search !== 'string' || search.length > MAX_SEARCH_LENGTH) throw new TypeError(`q must be a string of at most ${MAX_SEARCH_LENGTH} characters.`);
      search = search.trim();
    } catch (exception) { return error(res, 400, exception.message); }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) return error(res, 400, 'page is outside the supported range.');
    const where = search ? { name: { contains: search, mode: 'insensitive' } } : {};
    try {
      const { total, categories } = await service.list({ where, skip, take: limit });
      return res.status(200).json({
        success: true,
        data: categories.map(serialize),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch { return error(res, 500, 'Unable to fetch categories.'); }
  }

  async function create(req, res) {
    let data;
    try { data = validateBody(req.body, CREATE_FIELDS, { create: true }); }
    catch (exception) { return error(res, 400, exception.message); }
    try {
      const category = await service.create(data);
      return res.status(201).json({ success: true, data: serialize(category) });
    } catch (exception) {
      if (exception?.code === 'P2002') return error(res, 409, 'A category with this name already exists.');
      return error(res, 500, 'Unable to create category.');
    }
  }

  async function get(req, res) {
    let id;
    try { id = categoryId(req.params.id); }
    catch (exception) { return error(res, 400, exception.message); }
    try {
      const category = await service.get(id);
      if (!category) return error(res, 404, 'Category not found.');
      return res.status(200).json({ success: true, data: serialize(category) });
    } catch { return error(res, 500, 'Unable to fetch category.'); }
  }

  async function patch(req, res) {
    let id, data;
    try {
      id = categoryId(req.params.id);
      data = validateBody(req.body, UPDATE_FIELDS);
    } catch (exception) { return error(res, 400, exception.message); }
    try {
      const category = await service.update(id, data);
      if (!category) return error(res, 404, 'Category not found.');
      return res.status(200).json({ success: true, data: serialize(category) });
    } catch (exception) {
      if (exception?.code === 'P2002') return error(res, 409, 'A category with this name already exists.');
      return error(res, 500, 'Unable to update category.');
    }
  }

  async function patchAvailability(req, res) {
    let id;
    try { id = categoryId(req.params.id); }
    catch (exception) { return error(res, 400, exception.message); }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'isActive')) {
      return error(res, 400, 'Only the isActive field is accepted.');
    }
    if (typeof body.isActive !== 'boolean') return error(res, 400, 'isActive must be a boolean.');
    try {
      const category = await service.updateAvailability(id, body.isActive);
      if (!category) return error(res, 404, 'Category not found.');
      return res.status(200).json({ success: true, data: serialize(category) });
    } catch { return error(res, 500, 'Unable to update category availability.'); }
  }

  return { list, create, get, patch, patchAvailability };
}
