import express from 'express';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';
import { createAddressController } from './address.controller.js';

export function createAddressRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createAddressController(database);
  const customerAuth = [authenticate, authorizeRoles('CUSTOMER')];

  router.get('/', ...customerAuth, controller.listAddresses);
  router.post('/', ...customerAuth, controller.createAddress);
  router.put('/:id', ...customerAuth, controller.updateAddress);
  router.delete('/:id', ...customerAuth, controller.deleteAddress);

  return router;
}

const addressRouter = createAddressRouter();

export default addressRouter;
