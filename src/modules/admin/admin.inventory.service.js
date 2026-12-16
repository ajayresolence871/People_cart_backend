import prisma from '../../config/database.js';

export function createAdminInventoryService(database = prisma) {
  return {
    async adjustStock({ productId, adminUserId, type, quantity, reason }) {
      return database.$transaction(async (tx) => {
        const product = await tx.product.findUnique({
          where: { id: productId },
          select: { stockQuantity: true },
        });
        if (!product) return null;

        const previousStockQuantity = product.stockQuantity;
        const quantityDifference = type === 'INCREASE' ? quantity : -quantity;
        const newStockQuantity = previousStockQuantity + quantityDifference;
        if (newStockQuantity < 0) {
          throw Object.assign(new Error('Insufficient stock for this decrease.'), { code: 'ADMIN_INSUFFICIENT_STOCK' });
        }
        if (!Number.isSafeInteger(newStockQuantity) || newStockQuantity > 2147483647) {
          throw Object.assign(new Error('Stock quantity exceeds the supported range.'), { code: 'ADMIN_STOCK_OVERFLOW' });
        }

        const update = await tx.product.updateMany({
          where: { id: productId, stockQuantity: previousStockQuantity },
          data: { stockQuantity: newStockQuantity },
        });
        if (update.count !== 1) {
          throw Object.assign(new Error('Stock changed during the adjustment.'), { code: 'ADMIN_STOCK_CONFLICT' });
        }

        const adjustment = await tx.inventoryAdjustment.create({
          data: {
            productId,
            adminUserId,
            previousStockQuantity,
            newStockQuantity,
            quantityDifference,
            reason,
          },
        });
        return { stockQuantity: newStockQuantity, adjustment };
      });
    },

    async listAdjustments({ productId, skip, take }) {
      const where = { productId };
      const [total, adjustments] = await Promise.all([
        database.inventoryAdjustment.count({ where }),
        database.inventoryAdjustment.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take,
          include: { admin: { select: { id: true, fullName: true } } },
        }),
      ]);
      return { total, adjustments };
    },
  };
}
