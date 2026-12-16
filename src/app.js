
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import prisma from './config/database.js';
import authRouter from './modules/auth/auth.routes.js';
import addressRouter from './modules/address/address.routes.js';
import catalogRouter from './modules/catalog/catalog.routes.js';
import orderRouter from './modules/order/order.routes.js';
import quickOrderModeRouter from './modules/quick-order-mode/quick-order-mode.routes.js';
import householdRouter from './modules/household/household.routes.js';
import wishlistRouter from './modules/wishlist/wishlist.routes.js';
import razorpayRouter from './modules/payment/razorpay.routes.js';
import adminRouter from './modules/admin/admin.routes.js';
import deliveryRouter from './modules/delivery/delivery.routes.js';
import customerEventRouter from './modules/customer-event/customer-event.routes.js';

const app = express();

// Security headers
app.use(helmet());

// Cross-origin configuration
app.use(cors());

// Preserve the exact signed bytes for Razorpay before JSON parsing runs.
app.use('/api/payments/razorpay/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
app.use('/api/payments/razorpay/webhook', (error, req, res, next) => {
  if (!error) return next();
  return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook request body.' });
});

// Parse JSON request bodies for all other API routes.
app.use(express.json({ limit: '1mb' }));

// Log incoming requests
app.use(morgan('dev'));

app.use('/api/auth', authRouter);
app.use('/api/addresses', addressRouter);
app.use('/api/orders', orderRouter);
app.use('/api/quick-order-modes', quickOrderModeRouter);
app.use('/api/households', householdRouter);
app.use('/api/wishlist', wishlistRouter);
app.use('/api/payments/razorpay', razorpayRouter);
app.use('/api/admin', adminRouter);
app.use('/api/delivery', deliveryRouter);
app.use('/api/customer-events', customerEventRouter);
app.use('/api', catalogRouter);

// Health check API
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'People Cart API is running',
    timestamp: new Date().toISOString(),
  });
});
app.get('/api/db-check', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;

    res.status(200).json({
      success: true,
      message: 'PostgreSQL connected successfully!',
    });
  } catch (error) {
    console.error('Database connection failed:', error);

    res.status(500).json({
      success: false,
      message: 'Database connection failed',
    });
  }
});

export default app;
