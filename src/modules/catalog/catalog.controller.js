import prisma from '../../config/database.js';

const MAX_BIGINT = 9223372036854775807n;
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SEARCH_LENGTH = 100;

function queryString(value, name) {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a single string value.`);
  }
  return value;
}

function positiveBigInt(value, name) {
  if (value === null) return null;
  if (value.length > 19 || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError(`${name} must be a positive integer.`);
  }

  const parsed = BigInt(value);
  if (parsed > MAX_BIGINT) {
    throw new TypeError(`${name} is outside the supported range.`);
  }
  return parsed;
}

function positiveInteger(value, name, defaultValue, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === null) return defaultValue;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new TypeError(`${name} must be a positive integer.`);
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new TypeError(`${name} is outside the supported range.`);
  }
  return parsed;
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

function serializeCategory(category) {
  return {
    id: category.id.toString(),
    name: category.name,
    image_url: category.imageUrl,
    created_at: category.createdAt.toISOString(),
    is_active: category.isActive,
  };
}

export function createCatalogController(database = prisma) {
  async function listProducts(req, res) {
    let page;
    let limit;
    let categoryId;
    let search;

    try {
      page = positiveInteger(
        queryString(req.query.page, 'page'),
        'page',
        DEFAULT_PAGE,
      );
      limit = positiveInteger(
        queryString(req.query.limit, 'limit'),
        'limit',
        DEFAULT_LIMIT,
        MAX_LIMIT,
      );
      categoryId = positiveBigInt(
        queryString(req.query.categoryId, 'categoryId'),
        'categoryId',
      );
      search = queryString(req.query.q, 'q')?.trim() ?? '';

      if (search.length > MAX_SEARCH_LENGTH) {
        return res.status(400).json({
          success: false,
          message: `q must be ${MAX_SEARCH_LENGTH} characters or fewer.`,
        });
      }
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    const skip = (page - 1) * limit;
    if (!Number.isSafeInteger(skip)) {
      return res.status(400).json({
        success: false,
        message: 'page is outside the supported range.',
      });
    }

    const where = {
      isAvailable: true,
      ...(categoryId === null ? {} : { categoryId }),
      ...(search.length === 0
        ? {}
        : { name: { contains: search, mode: 'insensitive' } }),
    };

    try {
      const [total, products] = await Promise.all([
        database.product.count({ where }),
        database.product.findMany({
          where,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip,
          take: limit,
        }),
      ]);

      return res.status(200).json({
        success: true,
        data: products.map(serializeProduct),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      console.error('Product catalog request failed:', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to fetch products.',
      });
    }
  }

  async function getProductById(req, res) {
    let id;
    try {
      id = positiveBigInt(req.params.id, 'Product ID');
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    try {
      const product = await database.product.findUnique({ where: { id } });
      if (!product) {
        return res.status(404).json({
          success: false,
          message: 'Product not found.',
        });
      }

      return res.status(200).json({
        success: true,
        data: serializeProduct(product),
      });
    } catch (error) {
      console.error('Product details request failed:', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to fetch product.',
      });
    }
  }

  async function listCategories(_req, res) {
    try {
      const categories = await database.category.findMany({
        where: { isActive: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });

      return res.status(200).json({
        success: true,
        data: categories.map(serializeCategory),
      });
    } catch (error) {
      console.error('Category catalog request failed:', error);
      return res.status(500).json({
        success: false,
        message: 'Unable to fetch categories.',
      });
    }
  }

  return { listProducts, getProductById, listCategories };
}

const catalogController = createCatalogController();

export const { listProducts, getProductById, listCategories } =
  catalogController;
