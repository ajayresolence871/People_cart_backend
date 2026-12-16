CREATE TABLE "inventory_adjustments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "product_id" BIGINT NOT NULL,
  "admin_user_id" UUID NOT NULL,
  "previous_stock_quantity" INTEGER NOT NULL,
  "new_stock_quantity" INTEGER NOT NULL,
  "quantity_difference" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "inventory_adjustments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "inventory_adjustments_stock_nonnegative_check"
    CHECK ("previous_stock_quantity" >= 0 AND "new_stock_quantity" >= 0),
  CONSTRAINT "inventory_adjustments_difference_check"
    CHECK ("quantity_difference" = "new_stock_quantity" - "previous_stock_quantity"),
  CONSTRAINT "inventory_adjustments_product_id_fkey"
    FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
  CONSTRAINT "inventory_adjustments_admin_user_id_fkey"
    FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE
);

CREATE INDEX "inventory_adjustments_product_created_idx"
ON "inventory_adjustments"("product_id", "created_at" DESC, "id" DESC);

CREATE INDEX "inventory_adjustments_admin_created_idx"
ON "inventory_adjustments"("admin_user_id", "created_at" DESC);
