import prisma from '../../config/database.js';

const ACTIVE_ASSIGNMENT_STATUSES = ['PENDING', 'ACCEPTED'];
const ORDER_ITEMS_SELECT = {
  orderBy: { id: 'asc' },
  select: { id: true, productId: true, productName: true, quantity: true, unitPrice: true },
};
const ORDER_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  totalAmount: true,
  paymentMethod: true,
  paymentStatus: true,
  householdId: true,
  householdName: true,
  deliveryAddressSnapshot: true,
  items: ORDER_ITEMS_SELECT,
};

class AssignmentChangedError extends Error {}
class DeliveryStateChangedError extends Error {}

export function createDeliveryService(database = prisma) {
  return {
    async listOrders({ deliveryPartnerId, skip, take }) {
      const where = {
        deliveryPartnerId,
        status: { in: ACTIVE_ASSIGNMENT_STATUSES },
        order: { status: { not: 'delivered' } },
      };
      const [total, assignments] = await Promise.all([
        database.deliveryAssignment.count({ where }),
        database.deliveryAssignment.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          take,
          select: {
            id: true,
            status: true,
            createdAt: true,
            respondedAt: true,
            acceptedAt: true,
            pickedUpAt: true,
            deliveredAt: true,
            order: { select: ORDER_SELECT },
          },
        }),
      ]);
      return { total, assignments };
    },

    async listHistory({ deliveryPartnerId, skip, take }) {
      const where = {
        deliveryPartnerId,
        status: 'ACCEPTED',
        deliveredAt: { not: null },
        order: {
          status: 'delivered',
          assignedDeliveryPartnerId: deliveryPartnerId,
        },
      };
      const [total, assignments] = await Promise.all([
        database.deliveryAssignment.count({ where }),
        database.deliveryAssignment.findMany({
          where,
          orderBy: [
            { deliveredAt: 'desc' },
            { order: { createdAt: 'desc' } },
            { createdAt: 'desc' },
            { id: 'desc' },
          ],
          skip,
          take,
          select: {
            id: true,
            status: true,
            createdAt: true,
            respondedAt: true,
            acceptedAt: true,
            pickedUpAt: true,
            deliveredAt: true,
            order: { select: ORDER_SELECT },
          },
        }),
      ]);
      return { total, assignments };
    },

    getOrder({ orderId, deliveryPartnerId }) {
      return database.deliveryAssignment.findFirst({
        where: {
          orderId,
          deliveryPartnerId,
          status: { in: ACTIVE_ASSIGNMENT_STATUSES },
          order: { status: { not: 'delivered' } },
        },
        select: {
          id: true,
          status: true,
          createdAt: true,
          respondedAt: true,
          acceptedAt: true,
          pickedUpAt: true,
          deliveredAt: true,
          order: { select: ORDER_SELECT },
        },
      });
    },

    async respondToAssignment({ orderId, deliveryPartnerId, action, rejectionReason }) {
      try {
        return await database.$transaction(async (transaction) => {
          const lockedOrder = await transaction.$queryRaw`
            SELECT id FROM public.orders WHERE id = ${orderId} FOR UPDATE
          `;
          if (lockedOrder.length === 0) return { kind: 'missing' };

          await transaction.$queryRaw`
            SELECT id FROM public.delivery_assignments
            WHERE order_id = ${orderId} AND delivery_partner_id = ${deliveryPartnerId}::uuid
            FOR UPDATE
          `;
          const assignment = await transaction.deliveryAssignment.findFirst({
            where: { orderId, deliveryPartnerId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { id: true, status: true },
          });
          if (!assignment) return { kind: 'missing' };
          if (assignment.status !== 'PENDING') return { kind: 'conflict', currentStatus: assignment.status };

          const order = await transaction.order.findUnique({
            where: { id: orderId },
            select: { id: true, status: true, assignedDeliveryPartnerId: true },
          });
          if (!order || order.status !== 'preparing' || order.assignedDeliveryPartnerId !== deliveryPartnerId) {
            return { kind: 'order_ineligible' };
          }

          const now = new Date();
          const updatedAssignment = await transaction.deliveryAssignment.updateMany({
            where: { id: assignment.id, deliveryPartnerId, status: 'PENDING' },
            data: action === 'accept'
              ? { status: 'ACCEPTED', respondedAt: now, acceptedAt: now }
              : { status: 'REJECTED', respondedAt: now, rejectionReason },
          });
          if (updatedAssignment.count !== 1) return { kind: 'conflict', currentStatus: assignment.status };

          if (action === 'reject') {
            const cleared = await transaction.order.updateMany({
              where: { id: orderId, status: 'preparing', assignedDeliveryPartnerId: deliveryPartnerId },
              data: { assignedDeliveryPartnerId: null },
            });
            if (cleared.count !== 1) throw new AssignmentChangedError('Assignment pointer changed.');
          }

          const saved = await transaction.deliveryAssignment.findUnique({
            where: { id: assignment.id },
            select: { id: true, orderId: true, status: true, createdAt: true, respondedAt: true, acceptedAt: true, rejectionReason: true },
          });
          return { kind: 'updated', assignment: saved, orderStatus: order.status };
        }, { maxWait: 10_000, timeout: 15_000 });
      } catch (error) {
        if (error instanceof AssignmentChangedError) return { kind: 'order_ineligible' };
        throw error;
      }
    },

    async pickupOrder({ orderId, deliveryPartnerId }) {
      return database.$transaction(async (transaction) => {
        const lockedOrder = await transaction.$queryRaw`
          SELECT id FROM public.orders WHERE id = ${orderId} FOR UPDATE
        `;
        if (lockedOrder.length === 0) return { kind: 'missing' };

        await transaction.$queryRaw`
          SELECT id FROM public.delivery_assignments
          WHERE order_id = ${orderId} AND delivery_partner_id = ${deliveryPartnerId}::uuid
          FOR UPDATE
        `;
        const assignment = await transaction.deliveryAssignment.findFirst({
          where: { orderId, deliveryPartnerId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true, status: true, pickedUpAt: true },
        });
        if (!assignment) return { kind: 'missing' };
        if (assignment.status !== 'ACCEPTED') return { kind: 'conflict', reason: 'assignment_not_accepted' };
        if (assignment.pickedUpAt) return { kind: 'conflict', reason: 'already_picked_up' };

        const order = await transaction.order.findUnique({
          where: { id: orderId },
          select: { status: true, assignedDeliveryPartnerId: true },
        });
        if (order?.status !== 'preparing' || order.assignedDeliveryPartnerId !== deliveryPartnerId) {
          return { kind: 'ineligible' };
        }

        const pickedUpAt = new Date();
        const updated = await transaction.deliveryAssignment.updateMany({
          where: { id: assignment.id, deliveryPartnerId, status: 'ACCEPTED', pickedUpAt: null },
          data: { pickedUpAt },
        });
        if (updated.count !== 1) return { kind: 'conflict', reason: 'already_picked_up' };
        return { kind: 'picked_up', assignmentId: assignment.id, orderId, status: order.status, pickedUpAt };
      }, { maxWait: 10_000, timeout: 15_000 });
    },

    async transitionOrder({ orderId, deliveryPartnerId, actorUserId, targetStatus }) {
      try {
        return await database.$transaction(async (transaction) => {
          const lockedOrder = await transaction.$queryRaw`
            SELECT id FROM public.orders WHERE id = ${orderId} FOR UPDATE
          `;
          if (lockedOrder.length === 0) return { kind: 'missing' };

          await transaction.$queryRaw`
            SELECT id FROM public.delivery_assignments
            WHERE order_id = ${orderId} AND delivery_partner_id = ${deliveryPartnerId}::uuid
            FOR UPDATE
          `;
          const assignment = await transaction.deliveryAssignment.findFirst({
            where: { orderId, deliveryPartnerId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { id: true, status: true, pickedUpAt: true, deliveredAt: true },
          });
          if (!assignment) return { kind: 'missing' };
          if (assignment.status !== 'ACCEPTED') return { kind: 'conflict', reason: 'assignment_not_accepted' };

          const order = await transaction.order.findUnique({
            where: { id: orderId },
            select: { id: true, status: true, assignedDeliveryPartnerId: true },
          });
          if (!order || order.assignedDeliveryPartnerId !== deliveryPartnerId) return { kind: 'ineligible' };

          const fromStatus = targetStatus === 'out_for_delivery' ? 'preparing' : 'out_for_delivery';
          if (order.status !== fromStatus) return { kind: 'conflict', reason: 'order_status', currentStatus: order.status };
          if (targetStatus === 'out_for_delivery' && !assignment.pickedUpAt) {
            return { kind: 'conflict', reason: 'pickup_required' };
          }
          if (targetStatus === 'delivered' && assignment.deliveredAt) {
            return { kind: 'conflict', reason: 'already_delivered' };
          }

          const now = new Date();
          const updatedOrder = await transaction.order.updateMany({
            where: { id: orderId, status: fromStatus, assignedDeliveryPartnerId: deliveryPartnerId },
            data: { status: targetStatus },
          });
          if (updatedOrder.count !== 1) return { kind: 'conflict', reason: 'order_status', currentStatus: order.status };

          if (targetStatus === 'delivered') {
            const stamped = await transaction.deliveryAssignment.updateMany({
              where: { id: assignment.id, deliveryPartnerId, status: 'ACCEPTED', deliveredAt: null },
              data: { deliveredAt: now },
            });
            if (stamped.count !== 1) throw new DeliveryStateChangedError('Assignment completion timestamp changed.');
          }

          const reason = targetStatus === 'out_for_delivery'
            ? 'Delivery partner marked order out for delivery'
            : 'Delivery partner confirmed delivery';
          await transaction.orderStatusHistory.create({
            data: {
              orderId,
              previousStatus: fromStatus,
              newStatus: targetStatus,
              actorUserId,
              actorRole: 'DELIVERY_PARTNER',
              reason,
              createdAt: now,
            },
          });
          return { kind: 'transitioned', orderId, previousStatus: fromStatus, status: targetStatus, reason, occurredAt: now };
        }, { maxWait: 10_000, timeout: 15_000 });
      } catch (error) {
        if (error instanceof DeliveryStateChangedError) return { kind: 'conflict', reason: 'assignment_changed' };
        throw error;
      }
    },
  };
}
