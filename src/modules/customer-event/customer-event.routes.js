import express from 'express';
import { authenticateUser, authorizeRoles } from '../../middleware/auth.middleware.js';
import { createCustomerEventController } from './customer-event.controller.js';

export function createCustomerEventRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createCustomerEventController(database);
  router.post('/', authenticate, authorizeRoles('CUSTOMER'), controller.create);
  return router;
}
export default createCustomerEventRouter();
