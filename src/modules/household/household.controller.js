import { randomInt } from 'node:crypto';
import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
const MAX_INT = 2147483647;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOIN_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function apiError(status, message) {
  return Object.assign(new Error(message), { status });
}

function customerId(req) {
  const id = req.user?.id;
  return typeof id === 'string' && UUID_PATTERN.test(id) ? id : null;
}

function parseBigint(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,19}$/.test(text)) return null;
  try {
    const parsed = BigInt(text);
    return parsed > 0n && parsed <= MAX_BIGINT ? parsed : null;
  } catch {
    return null;
  }
}

function parseQuantity(value, { allowZero = false } = {}) {
  return Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= MAX_INT
    ? value
    : null;
}

function serializeHousehold(household) {
  if (!household) return null;
  return {
    id: household.id.toString(),
    name: household.name,
    joinCode: household.joinCode,
    createdBy: household.createdBy,
    createdAt: household.createdAt.toISOString(),
    members: (household.members ?? []).map((member) => ({
      householdId: member.householdId.toString(),
      userId: member.userId,
      memberRole: member.memberRole,
      joinedAt: member.joinedAt.toISOString(),
      displayName: member.user.fullName,
    })),
  };
}

function serializeBasketItem(item) {
  return {
    id: item.id.toString(),
    householdId: item.householdId.toString(),
    productId: item.productId.toString(),
    quantity: item.quantity,
    addedBy: item.addedBy,
    addedByName: item.addedByUser.fullName,
    createdAt: item.createdAt.toISOString(),
    product: {
      id: item.product.id.toString(),
      name: item.product.name,
      price: item.product.price.toFixed(2),
      imageUrl: item.product.imageUrl,
      stockQuantity: item.product.stockQuantity,
      maxPurchaseQuantity: item.product.maxPurchaseQuantity ?? null,
      isAvailable: item.product.isAvailable,
    },
  };
}

function generateJoinCode() {
  return `PC-${Array.from({ length: 4 }, () => JOIN_CODE_CHARS[randomInt(JOIN_CODE_CHARS.length)]).join('')}`;
}

function householdInclude() {
  return {
    members: {
      orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
      include: { user: { select: { id: true, fullName: true } } },
    },
  };
}

function itemInclude() {
  return {
    product: {
      select: {
        id: true,
        name: true,
        price: true,
        imageUrl: true,
        stockQuantity: true,
        maxPurchaseQuantity: true,
        isAvailable: true,
      },
    },
    addedByUser: { select: { id: true, fullName: true } },
  };
}

async function requireMembership(database, householdId, userId) {
  const membership = await database.householdMember.findUnique({
    where: { householdId_userId: { householdId, userId } },
    select: { householdId: true, userId: true, memberRole: true },
  });
  if (!membership) throw apiError(404, 'Household not found for this account.');
  return membership;
}

function logFailure(label, error) {
  console.error(label, { name: error?.name, code: error?.code });
}

export function createHouseholdController(database = prisma) {
  async function getMine(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    try {
      const membership = await database.householdMember.findFirst({
        where: { userId },
        orderBy: [{ joinedAt: 'desc' }, { householdId: 'desc' }],
        select: { householdId: true },
      });
      if (!membership) return res.status(200).json({ success: true, data: null });
      const household = await database.household.findUnique({
        where: { id: membership.householdId },
        include: householdInclude(),
      });
      return res.status(200).json({ success: true, data: serializeHousehold(household) });
    } catch (error) {
      logFailure('Household read failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to load household.' });
    }
  }

  async function create(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
        Object.keys(req.body).some((key) => key !== 'name') ||
        typeof req.body.name !== 'string' || req.body.name.trim().length < 1 ||
        req.body.name.trim().length > 100) {
      return res.status(400).json({ success: false, message: 'A household name of 1 to 100 characters is required.' });
    }
    try {
      let household;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          household = await database.$transaction(async (transaction) => {
            const created = await transaction.household.create({
              data: { name: req.body.name.trim(), joinCode: generateJoinCode(), createdBy: userId },
            });
            await transaction.householdMember.create({
              data: { householdId: created.id, userId, memberRole: 'owner' },
            });
            return transaction.household.findUnique({ where: { id: created.id }, include: householdInclude() });
          });
          break;
        } catch (error) {
          if (error?.code !== 'P2002' || attempt === 3) throw error;
        }
      }
      return res.status(201).json({ success: true, data: serializeHousehold(household) });
    } catch (error) {
      logFailure('Household create failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to create household.' });
    }
  }

  async function joinByCode(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== 'joinCode') || typeof body.joinCode !== 'string' ||
        !/^PC-[A-HJ-NP-Z2-9]{4}$/i.test(body.joinCode.trim())) {
      return res.status(400).json({ success: false, message: 'A valid household joinCode is required.' });
    }
    try {
      const household = await database.$transaction(async (transaction) => {
        const target = await transaction.household.findUnique({
          where: { joinCode: body.joinCode.trim().toUpperCase() },
        });
        if (!target) throw apiError(404, 'Household join code was not found.');
        await transaction.householdMember.upsert({
          where: { householdId_userId: { householdId: target.id, userId } },
          create: { householdId: target.id, userId, memberRole: 'member' },
          update: {},
        });
        return transaction.household.findUnique({ where: { id: target.id }, include: householdInclude() });
      });
      return res.status(200).json({ success: true, data: serializeHousehold(household) });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Household join failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to join household.' });
    }
  }

  async function listItems(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const householdId = parseBigint(req.params.householdId, 'Household ID');
    if (!householdId) return res.status(400).json({ success: false, message: 'A valid household ID is required.' });
    try {
      await requireMembership(database, householdId, userId);
      const items = await database.sharedBasketItem.findMany({
        where: { householdId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: itemInclude(),
      });
      return res.status(200).json({ success: true, data: items.map(serializeBasketItem) });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Shared basket read failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to load shared basket.' });
    }
  }

  async function addItem(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const householdId = parseBigint(req.params.householdId, 'Household ID');
    if (!householdId) return res.status(400).json({ success: false, message: 'A valid household ID is required.' });
    const productId = parseBigint(req.body?.productId, 'Product ID');
    const quantity = parseQuantity(req.body?.quantity ?? 1);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
        Object.keys(req.body).some((key) => !['productId', 'quantity'].includes(key)) || !productId || !quantity) {
      return res.status(400).json({ success: false, message: 'A valid productId and positive integer quantity are required.' });
    }
    try {
      const item = await database.$transaction(async (transaction) => {
        const locks = await transaction.$queryRaw`SELECT id FROM public.households WHERE id = ${householdId} FOR UPDATE`;
        if (locks.length === 0) throw apiError(404, 'Household not found for this account.');
        await requireMembership(transaction, householdId, userId);
        const productLocks = await transaction.$queryRaw`SELECT id FROM public.products WHERE id = ${productId} FOR UPDATE`;
        if (productLocks.length === 0) throw apiError(404, 'Product not found.');
        const product = await transaction.product.findUnique({
          where: { id: productId },
          include: { category: { select: { isActive: true } } },
        });
        if (!product) throw apiError(404, 'Product not found.');
        if (!product.isAvailable || (product.categoryId && !product.category?.isActive)) {
          throw apiError(409, 'This product is unavailable.');
        }
        const existing = await transaction.sharedBasketItem.findUnique({
          where: { householdId_productId: { householdId, productId } },
          select: { quantity: true },
        });
        const nextQuantity = (existing?.quantity ?? 0) + quantity;
        if (nextQuantity > product.stockQuantity) throw apiError(409, 'Requested quantity exceeds available stock.');
        if (product.maxPurchaseQuantity !== null && product.maxPurchaseQuantity !== undefined && nextQuantity > product.maxPurchaseQuantity) {
          throw apiError(409, 'Requested quantity exceeds the per-order purchase limit.');
        }
        return transaction.sharedBasketItem.upsert({
          where: { householdId_productId: { householdId, productId } },
          create: { householdId, productId, quantity: nextQuantity, addedBy: userId },
          update: { quantity: nextQuantity, addedBy: userId },
          include: itemInclude(),
        });
      });
      return res.status(200).json({ success: true, data: serializeBasketItem(item) });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Shared basket add failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to add product to shared basket.' });
    }
  }

  async function updateItem(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const householdId = parseBigint(req.params.householdId, 'Household ID');
    const itemId = parseBigint(req.params.itemId, 'Item ID');
    if (!householdId || !itemId) return res.status(400).json({ success: false, message: 'Valid household and item IDs are required.' });
    const quantity = parseQuantity(req.body?.quantity, { allowZero: true });
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
        Object.keys(req.body).some((key) => key !== 'quantity') || quantity === null) {
      return res.status(400).json({ success: false, message: 'quantity must be a non-negative integer.' });
    }
    try {
      const item = await database.$transaction(async (transaction) => {
        const householdLocks = await transaction.$queryRaw`SELECT id FROM public.households WHERE id = ${householdId} FOR UPDATE`;
        if (householdLocks.length === 0) throw apiError(404, 'Household not found for this account.');
        await requireMembership(transaction, householdId, userId);
        const itemLocks = await transaction.$queryRaw`SELECT id, product_id FROM public.shared_basket_items WHERE id = ${itemId} AND household_id = ${householdId} FOR UPDATE`;
        if (itemLocks.length === 0) throw apiError(404, 'Shared basket item not found.');
        if (quantity === 0) {
          await transaction.sharedBasketItem.delete({ where: { id: itemId } });
          return null;
        }
        const productId = itemLocks[0].product_id;
        const productLocks = await transaction.$queryRaw`SELECT id FROM public.products WHERE id = ${productId} FOR UPDATE`;
        if (productLocks.length === 0) throw apiError(404, 'Product not found.');
        const product = await transaction.product.findUnique({
          where: { id: productId }, include: { category: { select: { isActive: true } } },
        });
        if (!product?.isAvailable || (product.categoryId && !product.category?.isActive)) {
          throw apiError(409, 'This product is unavailable.');
        }
        if (quantity > product.stockQuantity) throw apiError(409, 'Requested quantity exceeds available stock.');
        if (product.maxPurchaseQuantity !== null && product.maxPurchaseQuantity !== undefined && quantity > product.maxPurchaseQuantity) {
          throw apiError(409, 'Requested quantity exceeds the per-order purchase limit.');
        }
        return transaction.sharedBasketItem.update({ where: { id: itemId }, data: { quantity }, include: itemInclude() });
      });
      return res.status(200).json({ success: true, data: item ? serializeBasketItem(item) : { id: itemId.toString(), deleted: true } });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Shared basket update failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to update shared basket item.' });
    }
  }

  async function removeItem(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const householdId = parseBigint(req.params.householdId, 'Household ID');
    const itemId = parseBigint(req.params.itemId, 'Item ID');
    if (!householdId || !itemId) return res.status(400).json({ success: false, message: 'Valid household and item IDs are required.' });
    try {
      await database.$transaction(async (transaction) => {
        const locks = await transaction.$queryRaw`SELECT id FROM public.households WHERE id = ${householdId} FOR UPDATE`;
        if (locks.length === 0) throw apiError(404, 'Household not found for this account.');
        await requireMembership(transaction, householdId, userId);
        const deleted = await transaction.sharedBasketItem.deleteMany({ where: { id: itemId, householdId } });
        if (deleted.count === 0) throw apiError(404, 'Shared basket item not found.');
      });
      return res.status(200).json({ success: true, data: { id: itemId.toString(), deleted: true } });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Shared basket remove failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to remove shared basket item.' });
    }
  }

  async function removeItems(req, res) {
    const userId = customerId(req);
    if (!userId) return res.status(401).json({ success: false, message: 'Invalid authenticated user.' });
    const householdId = parseBigint(req.params.householdId, 'Household ID');
    const ids = req.body?.itemIds;
    if (!householdId || !Array.isArray(ids) || ids.length > 100 || ids.some((value) => !parseBigint(value, 'Item ID'))) {
      return res.status(400).json({ success: false, message: 'itemIds must be a list of at most 100 valid item IDs.' });
    }
    const itemIds = [...new Set(ids.map((id) => parseBigint(id, 'Item ID').toString()))].map(BigInt);
    try {
      await database.$transaction(async (transaction) => {
        const locks = await transaction.$queryRaw`SELECT id FROM public.households WHERE id = ${householdId} FOR UPDATE`;
        if (locks.length === 0) throw apiError(404, 'Household not found for this account.');
        await requireMembership(transaction, householdId, userId);
        const result = await transaction.sharedBasketItem.deleteMany({ where: { householdId, id: { in: itemIds } } });
        if (result.count !== itemIds.length) throw apiError(404, 'One or more shared basket items were not found.');
      });
      return res.status(200).json({ success: true, data: { deletedCount: itemIds.length } });
    } catch (error) {
      if (Number.isInteger(error?.status)) return res.status(error.status).json({ success: false, message: error.message });
      logFailure('Shared basket bulk remove failed.', error);
      return res.status(500).json({ success: false, message: 'Unable to remove shared basket items.' });
    }
  }

  return { getMine, create, joinByCode, listItems, addItem, updateItem, removeItem, removeItems };
}
