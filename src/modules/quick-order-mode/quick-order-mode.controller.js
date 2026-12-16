import { randomUUID } from 'node:crypto';
import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_INT = 2147483647;
const MAX_ITEMS = 100;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function apiError(status, message) {
  return Object.assign(new Error(message), { status });
}

function customerId(req) {
  const id = req.user?.id;
  return typeof id === 'string' && UUID_PATTERN.test(id) ? id : null;
}

function parseProductId(value) {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : '';
  if (!/^\d+$/.test(text)) return null;
  try {
    const id = BigInt(text);
    return id > 0n && id <= MAX_BIGINT ? id : null;
  } catch {
    return null;
  }
}

function parseModeId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id.length > 0 && id.length <= 255 ? id : null;
}

function parseModeBody(body, { requireName = true } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Quick-order mode details must be a JSON object.' };
  }
  const allowed = new Set(['name', 'iconName', 'tagline', 'items']);
  if (Object.keys(body).some((field) => !allowed.has(field))) {
    return { error: 'Quick-order mode contains unsupported fields.' };
  }

  const fields = {};
  if (requireName || body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.trim().length === 0) {
      return { error: 'A non-empty mode name is required.' };
    }
    if (body.name.trim().length > 255) {
      return { error: 'Mode name must be 255 characters or fewer.' };
    }
    fields.name = body.name.trim();
  }

  for (const field of ['iconName', 'tagline']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string') {
      return { error: `${field} must be a string.` };
    }
    const value = body[field].trim();
    const maxLength = field === 'iconName' ? 64 : 512;
    if (value.length > maxLength) {
      return { error: `${field} must be ${maxLength} characters or fewer.` };
    }
    fields[field] = value;
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_ITEMS) {
    return { error: `items must contain between 1 and ${MAX_ITEMS} entries.` };
  }

  const quantities = new Map();
  for (const item of body.items) {
    if (
      item === null ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some((field) => field !== 'productId' && field !== 'quantity')
    ) {
      return { error: 'Each item must contain only productId and quantity.' };
    }
    const productId = parseProductId(item.productId);
    if (!productId) return { error: 'A product ID is invalid.' };
    if (
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > MAX_INT
    ) {
      return { error: 'Each item quantity must be a positive integer.' };
    }
    const key = productId.toString();
    const quantity = (quantities.get(key) ?? 0) + item.quantity;
    if (!Number.isSafeInteger(quantity) || quantity > MAX_INT) {
      return { error: 'The total quantity for a product is invalid.' };
    }
    quantities.set(key, quantity);
  }

  return { fields, quantities };
}

function serializeMode(mode, productsById) {
  return {
    id: mode.id,
    name: mode.name,
    iconName: mode.iconName ?? 'custom',
    tagline: mode.tagline ?? 'Custom collection',
    isPredefined: mode.isPredefined === true,
    createdAt: mode.createdAt.toISOString(),
    updatedAt: mode.updatedAt.toISOString(),
    items: mode.items.map((item) => {
      const productId = item.productId;
      const product = productsById.get(productId) ?? null;
      return {
        id: item.id,
        productId,
        quantity: item.quantity,
        createdAt: item.createdAt.toISOString(),
        product: product
          ? {
              id: product.id.toString(),
              name: product.name,
              price: product.price.toFixed(2),
              imageUrl: product.imageUrl,
              stockQuantity: product.stockQuantity,
              maxPurchaseQuantity: product.maxPurchaseQuantity ?? null,
              isAvailable: product.isAvailable,
            }
          : null,
      };
    }),
  };
}

async function productsById(database, ids) {
  const parsedIds = [...new Set(ids)]
    .map((id) => parseProductId(id))
    .filter(Boolean);
  if (parsedIds.length === 0) return new Map();
  const products = await database.product.findMany({
    where: { id: { in: parsedIds } },
    select: {
      id: true,
      name: true,
      price: true,
      imageUrl: true,
      stockQuantity: true,
      maxPurchaseQuantity: true,
      isAvailable: true,
    },
  });
  return new Map(products.map((product) => [product.id.toString(), product]));
}

async function verifyProducts(transaction, quantities) {
  const ids = [...quantities.keys()]
    .map((id) => BigInt(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const products = await transaction.product.findMany({
    where: { id: { in: ids } },
    select: { id: true },
  });
  const found = new Set(products.map((product) => product.id.toString()));
  if (ids.some((id) => !found.has(id.toString()))) {
    throw apiError(422, 'One or more products do not exist.');
  }
}

async function lockOwnedMode(transaction, id, userId) {
  const rows = await transaction.$queryRaw`
    SELECT id FROM public.quick_order_modes
    WHERE id = ${id} AND user_id = ${userId}
    FOR UPDATE
  `;
  if (rows.length === 0) throw apiError(404, 'Quick-order mode not found.');
  const mode = await transaction.quickOrderMode.findUnique({
    where: { id },
    select: { id: true, userId: true, isPredefined: true },
  });
  if (!mode || mode.userId !== userId) {
    throw apiError(404, 'Quick-order mode not found.');
  }
  if (mode.isPredefined === true) {
    throw apiError(409, 'Built-in quick-order modes cannot be changed.');
  }
  return mode;
}

export function createQuickOrderModeController(database = prisma) {
  async function list(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    }
    try {
      const modes = await database.quickOrderMode.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        include: { items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      });
      const products = await productsById(
        database,
        modes.flatMap((mode) => mode.items.map((item) => item.productId)),
      );
      return res.status(200).json({
        success: true,
        data: modes.map((mode) => serializeMode(mode, products)),
      });
    } catch (error) {
      console.error('Quick-order mode list failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to load quick-order modes.' });
    }
  }

  async function get(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    }
    const id = parseModeId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'A valid mode ID is required.' });
    try {
      const mode = await database.quickOrderMode.findFirst({
        where: { id, userId },
        include: { items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      });
      if (!mode) return res.status(404).json({ success: false, message: 'Quick-order mode not found.' });
      const products = await productsById(database, mode.items.map((item) => item.productId));
      return res.status(200).json({ success: true, data: serializeMode(mode, products) });
    } catch (error) {
      console.error('Quick-order mode read failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to load quick-order mode.' });
    }
  }

  async function create(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    }
    const parsed = parseModeBody(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    try {
      const mode = await database.$transaction(async (transaction) => {
        await verifyProducts(transaction, parsed.quantities);
        const now = new Date();
        const id = randomUUID();
        await transaction.quickOrderMode.create({
          data: {
            id,
            userId,
            name: parsed.fields.name,
            iconName: parsed.fields.iconName ?? 'custom',
            tagline: parsed.fields.tagline ?? `${parsed.quantities.size} items custom shortcut`,
            isPredefined: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        await transaction.quickOrderModeItem.createMany({
          data: [...parsed.quantities].map(([productId, quantity]) => ({
            id: randomUUID(),
            modeId: id,
            productId,
            quantity,
          })),
        });
        return transaction.quickOrderMode.findUnique({
          where: { id },
          include: { items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
        });
      });
      const products = await productsById(database, mode.items.map((item) => item.productId));
      return res.status(201).json({ success: true, data: serializeMode(mode, products) });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      console.error('Quick-order mode create failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to create quick-order mode.' });
    }
  }

  async function update(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    }
    const id = parseModeId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'A valid mode ID is required.' });
    const parsed = parseModeBody(req.body);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    try {
      const mode = await database.$transaction(async (transaction) => {
        await lockOwnedMode(transaction, id, userId);
        await verifyProducts(transaction, parsed.quantities);
        await transaction.quickOrderMode.update({
          where: { id },
          data: {
            name: parsed.fields.name,
            ...(parsed.fields.iconName === undefined ? {} : { iconName: parsed.fields.iconName }),
            ...(parsed.fields.tagline === undefined ? {} : { tagline: parsed.fields.tagline }),
            updatedAt: new Date(),
          },
        });
        await transaction.quickOrderModeItem.deleteMany({ where: { modeId: id } });
        await transaction.quickOrderModeItem.createMany({
          data: [...parsed.quantities].map(([productId, quantity]) => ({
            id: randomUUID(),
            modeId: id,
            productId,
            quantity,
          })),
        });
        return transaction.quickOrderMode.findUnique({
          where: { id },
          include: { items: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
        });
      });
      const products = await productsById(database, mode.items.map((item) => item.productId));
      return res.status(200).json({ success: true, data: serializeMode(mode, products) });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      console.error('Quick-order mode update failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to update quick-order mode.' });
    }
  }

  async function remove(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    }
    const id = parseModeId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'A valid mode ID is required.' });
    try {
      await database.$transaction(async (transaction) => {
        await lockOwnedMode(transaction, id, userId);
        await transaction.quickOrderMode.delete({ where: { id } });
      });
      return res.status(200).json({ success: true, data: { id, deleted: true } });
    } catch (error) {
      if (Number.isInteger(error?.status)) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      console.error('Quick-order mode delete failed.', { name: error?.name, code: error?.code });
      return res.status(500).json({ success: false, message: 'Unable to delete quick-order mode.' });
    }
  }

  return { list, get, create, update, remove };
}
