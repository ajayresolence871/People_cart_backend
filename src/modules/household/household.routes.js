import express from 'express';
import {
  authenticateUser,
  authorizeRoles,
} from '../../middleware/auth.middleware.js';
import { createHouseholdController } from './household.controller.js';

export function createHouseholdRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createHouseholdController(database);
  const customerAuth = [authenticate, authorizeRoles('CUSTOMER')];

  router.get('/', ...customerAuth, controller.getMine);
  router.post('/', ...customerAuth, controller.create);
  router.post('/join', ...customerAuth, controller.joinByCode);
  router.get('/:householdId/items', ...customerAuth, controller.listItems);
  router.post('/:householdId/items', ...customerAuth, controller.addItem);
  router.delete('/:householdId/items', ...customerAuth, controller.removeItems);
  router.patch('/:householdId/items/:itemId', ...customerAuth, controller.updateItem);
  router.delete('/:householdId/items/:itemId', ...customerAuth, controller.removeItem);

  return router;
}

const householdRouter = createHouseholdRouter();

export default householdRouter;
