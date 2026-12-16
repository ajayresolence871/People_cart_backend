CREATE TABLE "razorpay_webhook_event_conflicts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "event_id" VARCHAR(255) NOT NULL,
  "original_digest" CHAR(64) NOT NULL,
  "conflicting_digest" CHAR(64) NOT NULL,
  "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "razorpay_webhook_event_conflicts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "razorpay_webhook_event_conflicts_event_digest_key"
ON "razorpay_webhook_event_conflicts"("event_id", "conflicting_digest");

CREATE INDEX "razorpay_webhook_event_conflicts_event_received_idx"
ON "razorpay_webhook_event_conflicts"("event_id", "received_at");
