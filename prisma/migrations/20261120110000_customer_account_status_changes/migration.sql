CREATE TABLE "customer_account_status_changes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "admin_user_id" UUID NOT NULL,
  "previous_is_active" BOOLEAN NOT NULL,
  "new_is_active" BOOLEAN NOT NULL,
  "reason" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_account_status_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_account_status_changes_changed_check"
    CHECK ("previous_is_active" <> "new_is_active"),
  CONSTRAINT "customer_account_status_changes_reason_check"
    CHECK (length(btrim("reason")) > 0 AND length("reason") <= 500),
  CONSTRAINT "customer_account_status_changes_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
  CONSTRAINT "customer_account_status_changes_admin_user_id_fkey"
    FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE
);

CREATE INDEX "customer_account_status_customer_created_idx"
ON "customer_account_status_changes"("customer_id", "created_at" DESC, "id" DESC);

CREATE INDEX "customer_account_status_admin_created_idx"
ON "customer_account_status_changes"("admin_user_id", "created_at" DESC);
