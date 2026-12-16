import prisma from '../../config/database.js';

const CUSTOMER_SELECT = {
  id: true,
  fullName: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { orders: true } },
};

export function createAdminCustomerService(database = prisma) {
  return {
    async list({ where, skip, take }) {
      const [total, customers] = await Promise.all([
        database.user.count({ where }),
        database.user.findMany({
          where,
          select: {
            id: true,
            fullName: true,
            email: true,
            isActive: true,
            createdAt: true,
            _count: { select: { orders: true } },
          },
          orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
          skip,
          take,
        }),
      ]);
      return { total, customers };
    },

    get(id) {
      return database.user.findFirst({
        where: { id, role: 'CUSTOMER' },
        select: {
          ...CUSTOMER_SELECT,
          addresses: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              tag: true,
              houseNo: true,
              area: true,
              landmark: true,
              recipientName: true,
              phoneNumber: true,
              isDefault: true,
              createdAt: true,
            },
          },
        },
      });
    },

    async updateStatus({ customerId, adminUserId, isActive, reason }) {
      return database.$transaction(async (tx) => {
        const customer = await tx.user.findUnique({
          where: { id: customerId },
          select: { id: true, role: true, isActive: true },
        });
        if (!customer || customer.role !== 'CUSTOMER') return null;
        if (customer.isActive === isActive) {
          const unchanged = await tx.user.findUnique({ where: { id: customerId, role: 'CUSTOMER' }, select: CUSTOMER_SELECT });
          return unchanged ? { customer: unchanged, statusChange: null, changed: false } : null;
        }

        const changed = await tx.user.updateMany({
          where: { id: customerId, role: 'CUSTOMER', isActive: customer.isActive },
          data: { isActive },
        });
        if (changed.count !== 1) {
          throw Object.assign(new Error('Customer status changed concurrently.'), { code: 'ADMIN_CUSTOMER_STATUS_CONFLICT' });
        }

        const statusChange = await tx.customerAccountStatusChange.create({
          data: {
            customerId,
            adminUserId,
            previousIsActive: customer.isActive,
            newIsActive: isActive,
            reason,
          },
        });
        const updatedCustomer = await tx.user.findUnique({ where: { id: customerId }, select: CUSTOMER_SELECT });
        return { customer: updatedCustomer, statusChange, changed: true };
      });
    },
  };
}
