import express from 'express';
import { authenticateUser, authorizeRoles } from '../../middleware/auth.middleware.js';
import { createAdminController } from './admin.controller.js';
import { createAdminCategoryController } from './admin.category.controller.js';
import { createAdminInventoryController } from './admin.inventory.controller.js';
import { createAdminCustomerController } from './admin.customer.controller.js';
import { createAdminOrderController } from './admin.order.controller.js';
import { createAdminOperationsController } from './admin.operations.controller.js';

export function createAdminRouter(database, { authenticate = authenticateUser } = {}) {
  const router = express.Router();
  const controller = createAdminController(database);
  const categoryController = createAdminCategoryController(database);
  const inventoryController = createAdminInventoryController(database);
  const customerController = createAdminCustomerController(database);
  const orderController = createAdminOrderController(database);
  const operationsController = createAdminOperationsController(database);
  const adminAuth = [authenticate, authorizeRoles('ADMIN')];
  router.get('/products', ...adminAuth, controller.listProducts);
  router.post('/products', ...adminAuth, controller.createProduct);
  router.get('/products/:id', ...adminAuth, controller.getProduct);
  router.patch('/products/:id', ...adminAuth, controller.patchProduct);
  router.patch('/products/:id/availability', ...adminAuth, controller.patchAvailability);
  router.get('/categories', ...adminAuth, categoryController.list);
  router.post('/categories', ...adminAuth, categoryController.create);
  router.get('/categories/:id', ...adminAuth, categoryController.get);
  router.patch('/categories/:id', ...adminAuth, categoryController.patch);
  router.patch('/categories/:id/availability', ...adminAuth, categoryController.patchAvailability);
  router.post('/products/:id/inventory-adjustments', ...adminAuth, inventoryController.adjustStock);
  router.get('/products/:id/inventory-adjustments', ...adminAuth, inventoryController.listHistory);
  router.get('/customers', ...adminAuth, customerController.list);
  router.get('/customers/:id', ...adminAuth, customerController.get);
  router.patch('/customers/:id/status', ...adminAuth, customerController.updateStatus);
  router.get('/orders', ...adminAuth, orderController.list);
  router.get('/orders/:id', ...adminAuth, orderController.get);
  router.patch('/orders/:id/status', ...adminAuth, orderController.updateStatus);
  router.post('/orders/:id/assign-delivery-partner', ...adminAuth, orderController.assignDeliveryPartner);
  router.get('/dashboard/summary', ...adminAuth, operationsController.dashboardSummary);
  router.get('/dashboard/recent-orders', ...adminAuth, operationsController.recentOrders);
  router.get('/delivery-partners', ...adminAuth, operationsController.deliveryPartners);
  router.get('/delivery-orders', ...adminAuth, operationsController.deliveryOrders);
  router.get('/analytics/customer-behavior', ...adminAuth, operationsController.customerBehavior);
  return router;
}

const adminRouter = createAdminRouter();
export default adminRouter;
