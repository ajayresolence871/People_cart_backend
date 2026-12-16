import prisma from '../../config/database.js';

export function createAdminCategoryService(database = prisma) {
  return {
    async list({ where, skip, take }) {
      const [total, categories] = await Promise.all([
        database.category.count({ where }),
        database.category.findMany({
          where,
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip,
          take,
        }),
      ]);
      return { total, categories };
    },
    get(id) {
      return database.category.findUnique({ where: { id } });
    },
    create(data) {
      return database.category.create({ data });
    },
    async update(id, data) {
      try {
        return await database.category.update({ where: { id }, data });
      } catch (error) {
        if (error?.code === 'P2025') return null;
        throw error;
      }
    },
    async updateAvailability(id, isActive) {
      try {
        return await database.category.update({ where: { id }, data: { isActive } });
      } catch (error) {
        if (error?.code === 'P2025') return null;
        throw error;
      }
    },
  };
}
