ALTER TABLE "razorpay_checkout_attempts"
ADD COLUMN "household_id" BIGINT,
ADD COLUMN "household_name" TEXT,
ADD COLUMN "capture_claim_token" UUID,
ADD COLUMN "capture_claim_expires_at" TIMESTAMPTZ(6);
