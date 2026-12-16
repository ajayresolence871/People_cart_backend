import 'dotenv/config';
import prisma from '../src/config/database.js';
import { createRazorpayGateway } from '../src/modules/payment/razorpay.gateway.js';
import { createRazorpayWebhookController } from '../src/modules/payment/razorpay.webhook.js';

function batchSize() {
  const raw = process.env.RAZORPAY_WEBHOOK_BATCH_SIZE;
  const value = raw === undefined ? 25 : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new Error('RAZORPAY_WEBHOOK_BATCH_SIZE must be an integer from 1 through 100.');
  }
  return value;
}

try {
  const gateway = createRazorpayGateway();
  gateway.assertConfigured();
  const controller = createRazorpayWebhookController(prisma, { gateway });
  const summary = await controller.processBatch({ limit: batchSize() });
  console.log('Razorpay webhook batch completed.', summary);
  if (summary.retry > 0 || summary.parked > 0 || summary.manualReview > 0 || summary.lostClaim > 0) {
    process.exitCode = 2;
  }
} catch (error) {
  console.error('Razorpay webhook batch failed.', { name: error?.name, code: error?.code });
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
