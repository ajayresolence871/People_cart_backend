ALTER TABLE "public"."orders"
  ADD COLUMN "household_id" BIGINT,
  ADD COLUMN "household_name" TEXT;

ALTER TABLE "public"."orders"
  ADD CONSTRAINT "orders_household_id_fkey"
  FOREIGN KEY ("household_id") REFERENCES "public"."households"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "orders_household_id_created_at_idx"
  ON "public"."orders"("household_id", "created_at" DESC);
