import express from 'express';
import { authenticateUser, authorizeRoles } from '../../middleware/auth.middleware.js';
import { createRazorpayController } from './razorpay.controller.js';
import { createRazorpayWebhookController } from './razorpay.webhook.js';

export function createRazorpayRouter(database, options = {}) {
  const { authenticate = authenticateUser, ...paymentOptions } = options;
  const router = express.Router();
  const controller = createRazorpayController(database, paymentOptions);
  const webhookController = createRazorpayWebhookController(database, paymentOptions);
  router.post('/webhook', webhookController.receive);
  router.post(
    '/create-order',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.createOrder,
  );
  router.post(
    '/verify',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.verifyPayment,
  );
  router.get(
    '/:attemptId/status',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.getAttemptStatus,
  );
  router.post(
    '/:attemptId/cancel',
    authenticate,
    authorizeRoles('CUSTOMER'),
    controller.cancelAttempt,
  );
  return router;
}

const razorpayRouter = createRazorpayRouter();
export default razorpayRouter;
