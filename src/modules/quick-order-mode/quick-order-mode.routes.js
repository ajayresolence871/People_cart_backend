import express from 'express';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';
import { createQuickOrderModeController } from './quick-order-mode.controller.js';

export function createQuickOrderModeRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createQuickOrderModeController(database);
  const customerAuth = [authenticate, authorizeRoles('CUSTOMER')];

  router.get('/', ...customerAuth, controller.list);
  router.post('/', ...customerAuth, controller.create);
  router.get('/:id', ...customerAuth, controller.get);
  router.put('/:id', ...customerAuth, controller.update);
  router.delete('/:id', ...customerAuth, controller.remove);

  return router;
}

const quickOrderModeRouter = createQuickOrderModeRouter();

export default quickOrderModeRouter;
