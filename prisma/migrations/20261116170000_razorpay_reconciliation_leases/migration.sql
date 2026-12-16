ALTER TABLE "razorpay_checkout_attempts"
ADD COLUMN "reconciliation_claim_token" UUID,
ADD COLUMN "reconciliation_claim_expires_at" TIMESTAMPTZ(6),
ADD COLUMN "reconciliation_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "reconciliation_last_checked_at" TIMESTAMPTZ(6),
ADD COLUMN "reconciliation_outcome" TEXT,
ADD COLUMN "reconciliation_next_at" TIMESTAMPTZ(6);

CREATE INDEX "razorpay_checkout_attempts_reconciliation_due_idx"
ON "razorpay_checkout_attempts" ("status", "expires_at", "reconciliation_next_at");
