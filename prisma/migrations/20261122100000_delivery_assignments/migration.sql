CREATE TYPE "DeliveryAssignmentStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED');

CREATE TABLE "delivery_assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" BIGINT NOT NULL,
    "delivery_partner_id" UUID NOT NULL,
    "admin_user_id" UUID NOT NULL,
    "status" "DeliveryAssignmentStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responded_at" TIMESTAMPTZ(6),
    "accepted_at" TIMESTAMPTZ(6),
    "rejection_reason" TEXT,

    CONSTRAINT "delivery_assignments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_assignments_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    CONSTRAINT "delivery_assignments_delivery_partner_id_fkey" FOREIGN KEY ("delivery_partner_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    CONSTRAINT "delivery_assignments_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE CASCADE
);

CREATE INDEX "delivery_assignments_partner_status_created_idx"
ON "delivery_assignments"("delivery_partner_id", "status", "created_at" DESC);

CREATE INDEX "delivery_assignments_order_created_idx"
ON "delivery_assignments"("order_id", "created_at" DESC);

CREATE UNIQUE INDEX "delivery_assignments_one_active_order_key"
ON "delivery_assignments"("order_id")
WHERE "status" IN ('PENDING', 'ACCEPTED');
