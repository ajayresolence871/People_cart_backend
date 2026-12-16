ALTER TABLE "public"."delivery_assignments"
ADD COLUMN "picked_up_at" TIMESTAMPTZ(6),
ADD COLUMN "delivered_at" TIMESTAMPTZ(6);
