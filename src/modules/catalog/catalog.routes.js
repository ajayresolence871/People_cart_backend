import express from 'express';
import {
  getProductById,
  listCategories,
  listProducts,
} from './catalog.controller.js';

const router = express.Router();

router.get('/products', listProducts);
router.get('/products/:id', getProductById);
router.get('/categories', listCategories);

export default router;
