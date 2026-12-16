import 'dotenv/config';
import prisma from '../src/config/database.js';
import { createRazorpayController } from '../src/modules/payment/razorpay.controller.js';
import { createRazorpayGateway } from '../src/modules/payment/razorpay.gateway.js';

function batchSizeFromEnvironment(value) {
  if (value === undefined || value === '') return 25;
  if (!/^\d+$/.test(value)) throw new Error('RAZORPAY_RECONCILE_BATCH_SIZE must be an integer from 1 to 100.');
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size < 1 || size > 100) {
    throw new Error('RAZORPAY_RECONCILE_BATCH_SIZE must be an integer from 1 to 100.');
  }
  return size;
}

try {
  const limit = batchSizeFromEnvironment(process.env.RAZORPAY_RECONCILE_BATCH_SIZE);
  const controller = createRazorpayController(prisma, { gateway: createRazorpayGateway() });
  const summary = await controller.reconcileExpiredAttempts({ limit });
  console.log('Razorpay reconciliation run completed.', summary);
  if (summary.waiting > 0 || summary.conflicts > 0) process.exitCode = 2;
} catch (error) {
  // Avoid printing request data, gateway responses, credentials or headers.
  console.error('Razorpay reconciliation run failed.', {
    name: error?.name,
    code: error?.code,
  });
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
