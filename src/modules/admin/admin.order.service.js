import prisma from '../../config/database.js';

export function createAdminOrderService(database = prisma) {
  return {
    async list({ where, skip, take }) {
      const [total, orders] = await Promise.all([
        database.order.count({ where }),
        database.order.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take,
          select: {
            id: true,
            userId: true,
            totalAmount: true,
            status: true,
            createdAt: true,
            paymentMethod: true,
            paymentStatus: true,
            householdId: true,
            householdName: true,
            customer: { select: { id: true, fullName: true, email: true } },
            deliveryPartner: { select: { id: true, fullName: true } },
            items: { select: { quantity: true } },
          },
        }),
      ]);
      return { total, orders };
    },

    get(id) {
      return database.order.findUnique({
        where: { id },
        select: {
          id: true,
          userId: true,
          totalAmount: true,
          status: true,
          createdAt: true,
          paymentMethod: true,
          paymentStatus: true,
          householdId: true,
          householdName: true,
          deliveryAddressSnapshot: true,
          customer: { select: { id: true, fullName: true, email: true } },
          deliveryPartner: { select: { id: true, fullName: true } },
          items: {
            orderBy: { id: 'asc' },
            select: { id: true, productId: true, productName: true, quantity: true, unitPrice: true },
          },
          razorpayCheckoutAttempt: { select: { razorpayOrderId: true, razorpayPaymentId: true } },
          statusHistory: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, previousStatus: true, newStatus: true, actorRole: true, reason: true, createdAt: true } },
        },
      });
    },

    transitionToPreparing({ id, expectedStatus, reason, actorUserId, actorRole }) {
      return database.$transaction(async (transaction) => {
        const locked = await transaction.$queryRaw`
          SELECT id FROM public.orders WHERE id = ${id} FOR UPDATE
        `;
        if (locked.length === 0) return { kind: 'missing' };

        const current = await transaction.order.findUnique({
          where: { id },
          select: { id: true, status: true },
        });
        if (!current) return { kind: 'missing' };
        if (current.status !== expectedStatus) {
          return { kind: 'conflict', currentStatus: current.status };
        }

        const changed = await transaction.order.updateMany({
          where: { id, status: expectedStatus },
          data: { status: 'preparing' },
        });
        if (changed.count !== 1) return { kind: 'conflict', currentStatus: current.status };

        const history = await transaction.orderStatusHistory.create({
          data: {
            orderId: id,
            previousStatus: expectedStatus,
            newStatus: 'preparing',
            actorUserId,
            actorRole,
            reason,
          },
          select: { id: true, createdAt: true },
        });
        return {
          kind: 'updated',
          order: await transaction.order.findUnique({
            where: { id },
            select: {
              id: true,
              status: true,
              paymentMethod: true,
              paymentStatus: true,
              createdAt: true,
              totalAmount: true,
              householdId: true,
              householdName: true,
            },
          }),
          history,
        };
      }, { maxWait: 10_000, timeout: 15_000 });
    },

    assignDeliveryPartner({ id, deliveryPartnerId, adminUserId }) {
      return database.$transaction(async (transaction) => {
        const lockedOrders = await transaction.$queryRaw`
          SELECT id FROM public.orders WHERE id = ${id} FOR UPDATE
        `;
        if (lockedOrders.length === 0) return { kind: 'missing_order' };

        const order = await transaction.order.findUnique({
          where: { id },
          select: { id: true, status: true, assignedDeliveryPartnerId: true },
        });
        if (!order) return { kind: 'missing_order' };
        if (order.status !== 'preparing') return { kind: 'order_not_preparing', currentStatus: order.status };
        if (order.assignedDeliveryPartnerId) return { kind: 'already_assigned' };

        const activeAssignment = await transaction.deliveryAssignment.findFirst({
          where: { orderId: id, status: { in: ['PENDING', 'ACCEPTED'] } },
          select: { id: true },
        });
        if (activeAssignment) return { kind: 'active_assignment_exists' };

        await transaction.$queryRaw`
          SELECT id FROM public.users WHERE id = ${deliveryPartnerId}::uuid FOR SHARE
        `;
        const partner = await transaction.user.findUnique({
          where: { id: deliveryPartnerId },
          select: { id: true, fullName: true, role: true, isActive: true },
        });
        if (!partner) return { kind: 'missing_partner' };
        if (partner.role !== 'DELIVERY_PARTNER') return { kind: 'partner_wrong_role' };
        if (!partner.isActive) return { kind: 'partner_inactive' };

        const updated = await transaction.order.updateMany({
          where: { id, status: 'preparing', assignedDeliveryPartnerId: null },
          data: { assignedDeliveryPartnerId: partner.id },
        });
        if (updated.count !== 1) return { kind: 'order_changed' };

        const assignment = await transaction.deliveryAssignment.create({
          data: {
            orderId: id,
            deliveryPartnerId: partner.id,
            adminUserId,
            status: 'PENDING',
          },
          select: {
            id: true,
            orderId: true,
            deliveryPartnerId: true,
            adminUserId: true,
            status: true,
            createdAt: true,
            respondedAt: true,
            acceptedAt: true,
            rejectionReason: true,
          },
        });
        return { kind: 'assigned', assignment, partner, orderStatus: 'preparing' };
      }, { maxWait: 10_000, timeout: 15_000 });
    },
  };
}
