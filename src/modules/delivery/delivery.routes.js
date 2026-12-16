import express from 'express';
import { authenticateUser, authorizeRoles } from '../../middleware/auth.middleware.js';
import { createDeliveryController } from './delivery.controller.js';

export function createDeliveryRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createDeliveryController(database);
  const partnerAuth = [authenticate, authorizeRoles('DELIVERY_PARTNER')];

  router.get('/orders', ...partnerAuth, controller.listOrders);
  router.get('/history', ...partnerAuth, controller.listHistory);
  router.get('/orders/:id', ...partnerAuth, controller.getOrder);
  router.post('/orders/:id/accept', ...partnerAuth, controller.accept);
  router.post('/orders/:id/reject', ...partnerAuth, controller.reject);
  router.post('/orders/:id/pickup', ...partnerAuth, controller.pickup);
  router.post('/orders/:id/out-for-delivery', ...partnerAuth, controller.outForDelivery);
  router.post('/orders/:id/deliver', ...partnerAuth, controller.deliver);
  return router;
}

const deliveryRouter = createDeliveryRouter();
export default deliveryRouter;
