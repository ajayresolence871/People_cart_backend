CREATE TABLE "razorpay_webhook_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "event_id" VARCHAR(255),
  "event_type" VARCHAR(100) NOT NULL,
  "payment_id" VARCHAR(64),
  "order_id" VARCHAR(64),
  "account_id" VARCHAR(255),
  "raw_body_sha256" CHAR(64) NOT NULL,
  "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processing_status" VARCHAR(30) NOT NULL DEFAULT 'pending',
  "retry_count" INTEGER NOT NULL DEFAULT 0,
  "last_outcome" VARCHAR(120),
  "last_error" VARCHAR(80),
  "processed_at" TIMESTAMPTZ(6),
  "next_attempt_at" TIMESTAMPTZ(6),
  "processing_claim_token" UUID,
  "processing_claim_expires_at" TIMESTAMPTZ(6),
  CONSTRAINT "razorpay_webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "razorpay_webhook_events_event_id_key"
ON "razorpay_webhook_events"("event_id");

CREATE INDEX "razorpay_webhook_events_due_idx"
ON "razorpay_webhook_events"("processing_status", "next_attempt_at", "received_at");

CREATE INDEX "razorpay_webhook_events_order_id_idx"
ON "razorpay_webhook_events"("order_id");

CREATE INDEX "razorpay_webhook_events_payment_id_idx"
ON "razorpay_webhook_events"("payment_id");
