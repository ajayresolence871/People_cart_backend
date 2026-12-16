import express from 'express';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';
import { createOrderController } from './order.controller.js';

export function createOrderRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createOrderController(database);

  router.get(
    '/',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.listMine,
  );

  router.get(
    '/:id/tracking',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.getTracking,
  );

  router.post(
    '/:id/cancel',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.cancel,
  );

  router.post(
    '/household-checkout',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.householdCheckout,
  );

  router.post(
    '/checkout',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.checkout,
  );

  return router;
}

const orderRouter = createOrderRouter();

export default orderRouter;
