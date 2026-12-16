import express from 'express';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';
import { createWishlistController } from './wishlist.controller.js';

export function createWishlistRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createWishlistController(database);
  const customerAuth = [authenticate, authorizeRoles('CUSTOMER')];

  router.get('/', ...customerAuth, controller.list);
  router.post('/', ...customerAuth, controller.add);
  router.get('/check/:productId', ...customerAuth, controller.check);
  router.delete('/:productId', ...customerAuth, controller.remove);

  return router;
}

const wishlistRouter = createWishlistRouter();

export default wishlistRouter;
