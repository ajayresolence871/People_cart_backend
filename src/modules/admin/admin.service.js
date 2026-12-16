import prisma from '../../config/database.js';

export function createAdminService(database = prisma) {
  return {
    async listProducts({ where, skip, take }) {
      const [total, products] = await Promise.all([
        database.product.count({ where }),
        database.product.findMany({
          where,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip,
          take,
        }),
      ]);
      return { total, products };
    },

    findCategory(id) {
      return database.category.findUnique({ where: { id }, select: { id: true, isActive: true } });
    },

    createProduct(data) {
      return database.product.create({ data });
    },

    getProduct(id) {
      return database.product.findUnique({
        where: { id },
        include: { category: { select: { id: true, name: true, imageUrl: true, isActive: true } } },
      });
    },

    async updateProduct(id, data) {
      const include = { category: { select: { id: true, name: true, imageUrl: true, isActive: true } } };
      if (!Object.hasOwn(data, 'stockQuantity')) {
        try {
          return await database.product.update({ where: { id }, data, include });
        } catch (error) {
          if (error?.code === 'P2025') return null;
          throw error;
        }
      }

      return database.$transaction(async (tx) => {
        const current = await tx.product.findUnique({ where: { id }, select: { stockQuantity: true } });
        if (!current) return null;
        const result = await tx.product.updateMany({
          where: { id, stockQuantity: current.stockQuantity },
          data,
        });
        if (result.count !== 1) {
          throw Object.assign(new Error('Product stock changed during the update.'), { code: 'ADMIN_STOCK_CONFLICT' });
        }
        return tx.product.findUnique({ where: { id }, include });
      });
    },

    updateAvailability(id, isAvailable) {
      return database.product.update({
        where: { id },
        data: { isAvailable },
        include: { category: { select: { id: true, name: true, imageUrl: true, isActive: true } } },
      })
        .catch((error) => {
          if (error?.code === 'P2025') return null;
          throw error;
        });
    },
  };
}
