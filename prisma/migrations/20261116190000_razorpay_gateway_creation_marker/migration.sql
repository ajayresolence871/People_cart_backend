ALTER TABLE "razorpay_checkout_attempts"
ADD COLUMN "gateway_order_creation_started_at" TIMESTAMPTZ(6);

-- Existing attempts may have had their lease cleared after an ambiguous
-- gateway response. Treat their gateway creation as possibly started.
UPDATE "razorpay_checkout_attempts"
SET "gateway_order_creation_started_at" = "created_at"
WHERE "gateway_order_creation_started_at" IS NULL;
