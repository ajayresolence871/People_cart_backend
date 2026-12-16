ALTER TABLE "razorpay_checkout_attempts"
ADD COLUMN "gateway_order_claim_token" UUID,
ADD COLUMN "gateway_order_claim_expires_at" TIMESTAMPTZ(6);
