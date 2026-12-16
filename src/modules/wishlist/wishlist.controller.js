import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function customerId(req) {
  const id = req.user?.id;
  return typeof id === 'string' && UUID_PATTERN.test(id) ? id : null;
}

function parseProductId(value) {
  if (typeof value !== 'string' || value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  try {
    const id = BigInt(value);
    return id <= MAX_BIGINT ? id : null;
  } catch {
    return null;
  }
}

const productSelect = {
  id: true,
  name: true,
  description: true,
  price: true,
  imageUrl: true,
  categoryId: true,
  stockQuantity: true,
  maxPurchaseQuantity: true,
  isAvailable: true,
  createdAt: true,
};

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

function serializeEntry(entry) {
  return {
    productId: entry.productId.toString(),
    createdAt: entry.createdAt.toISOString(),
    product: serializeProduct(entry.product),
  };
}

function logFailure(label, error) {
  console.error(label, { name: error?.name, code: error?.code });
}

export function createWishlistController(database = prisma) {
  async function list(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated customer.',
      });
    }

    try {
      const entries = await database.customerWishlist.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { productId: 'desc' }],
        include: { product: { select: productSelect } },
      });
      return res.status(200).json({
        success: true,
        data: entries.map(serializeEntry),
      });
    } catch (error) {
      logFailure('Customer wishlist list failed.', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to load your wishlist.',
      });
    }
  }

  async function add(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated customer.',
      });
    }

    const body = req.body;
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((field) => field !== 'productId')
    ) {
      return res.status(400).json({
        success: false,
        message: 'Request body must contain only productId.',
      });
    }
    const productId = parseProductId(body.productId);
    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'A valid productId is required.',
      });
    }

    try {
      const product = await database.product.findUnique({
        where: { id: productId },
        select: productSelect,
      });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: 'Product not found.',
        });
      }

      const where = { userId_productId: { userId, productId } };
      const existing = await database.customerWishlist.findUnique({
        where,
        include: { product: { select: productSelect } },
      });
      if (existing) {
        return res.status(200).json({
          success: true,
          data: serializeEntry(existing),
        });
      }

      try {
        const entry = await database.customerWishlist.create({
          data: { userId, productId },
          include: { product: { select: productSelect } },
        });
        return res.status(201).json({
          success: true,
          data: serializeEntry(entry),
        });
      } catch (error) {
        // The database unique constraint handles simultaneous duplicate adds.
        if (error?.code !== 'P2002') throw error;
        const entry = await database.customerWishlist.findUnique({
          where,
          include: { product: { select: productSelect } },
        });
        if (!entry) throw error;
        return res.status(200).json({
          success: true,
          data: serializeEntry(entry),
        });
      }
    } catch (error) {
      logFailure('Customer wishlist add failed.', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to add this product to your wishlist.',
      });
    }
  }

  async function remove(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated customer.',
      });
    }

    const productId = parseProductId(req.params.productId);
    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'A valid product ID is required.',
      });
    }

    try {
      const result = await database.customerWishlist.deleteMany({
        where: { userId, productId },
      });
      if (result.count === 0) {
        return res.status(404).json({
          success: false,
          message: 'Wishlist item not found.',
        });
      }
      return res.status(200).json({
        success: true,
        data: { productId: productId.toString(), deleted: true },
      });
    } catch (error) {
      logFailure('Customer wishlist remove failed.', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to remove this product from your wishlist.',
      });
    }
  }

  async function check(req, res) {
    const userId = customerId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authenticated customer.',
      });
    }

    const productId = parseProductId(req.params.productId);
    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'A valid product ID is required.',
      });
    }

    try {
      const product = await database.product.findUnique({
        where: { id: productId },
        select: { id: true },
      });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: 'Product not found.',
        });
      }
      const entry = await database.customerWishlist.findUnique({
        where: { userId_productId: { userId, productId } },
        select: { productId: true },
      });
      return res.status(200).json({
        success: true,
        data: { productId: productId.toString(), isSaved: entry !== null },
      });
    } catch (error) {
      logFailure('Customer wishlist check failed.', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to check this product in your wishlist.',
      });
    }
  }

  return { list, add, remove, check };
}
