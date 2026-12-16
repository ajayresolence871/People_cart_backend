-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('customer', 'admin', 'delivery_partner');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'customer',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "price" DECIMAL(10,2) NOT NULL,
    "image_url" TEXT,
    "category_id" BIGINT,
    "stock_quantity" INTEGER NOT NULL DEFAULT 0,
    "is_available" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "categories" (
    "id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "image_url" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" BIGSERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "total_amount" DECIMAL(10,2) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'placed',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assigned_delivery_partner_id" UUID,
    "delivery_address_snapshot" JSONB,
    "payment_method" TEXT,
    "payment_status" TEXT,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" BIGSERIAL NOT NULL,
    "order_id" BIGINT NOT NULL,
    "product_id" BIGINT,
    "product_name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" DECIMAL(10,2) NOT NULL,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_addresses" (
    "user_id" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "house_no" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "landmark" TEXT NOT NULL DEFAULT '',
    "recipient_name" TEXT NOT NULL,
    "phone_number" TEXT NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_addresses_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "customer_events" (
    "id" BIGSERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "product_id" TEXT,
    "search_term" TEXT,
    "results_count" INTEGER,
    "order_id" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_wishlist" (
    "user_id" UUID NOT NULL,
    "product_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "households" (
    "id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "join_code" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "households_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "household_members" (
    "household_id" BIGINT NOT NULL,
    "user_id" UUID NOT NULL,
    "member_role" TEXT NOT NULL DEFAULT 'member',
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "household_members_pkey" PRIMARY KEY ("household_id","user_id")
);

-- CreateTable
CREATE TABLE "quick_order_modes" (
    "id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "icon_name" TEXT DEFAULT 'custom',
    "tagline" TEXT DEFAULT 'Custom collection',
    "is_predefined" BOOLEAN DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT timezone('utc'::text, now()),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT "quick_order_modes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quick_order_mode_items" (
    "id" TEXT NOT NULL,
    "mode_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT "quick_order_mode_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_basket_items" (
    "id" BIGSERIAL NOT NULL,
    "household_id" BIGINT NOT NULL,
    "product_id" BIGINT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "added_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_basket_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "razorpay_checkout_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "razorpay_order_id" TEXT,
    "razorpay_payment_id" TEXT,
    "items_snapshot" JSONB NOT NULL,
    "address_snapshot" JSONB NOT NULL,
    "total_amount" DECIMAL(12,2) NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "status" TEXT NOT NULL,
    "order_id" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '00:30:00'::interval),

    CONSTRAINT "razorpay_checkout_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "categories_name_key" ON "categories"("name");

-- CreateIndex
CREATE INDEX "orders_assigned_delivery_partner_status_idx" ON "orders"("assigned_delivery_partner_id", "status", "created_at" DESC) WHERE (assigned_delivery_partner_id IS NOT NULL);

-- CreateIndex
CREATE INDEX "customer_events_created_at_idx" ON "customer_events"("created_at" DESC);

-- CreateIndex
CREATE INDEX "customer_events_product_type_idx" ON "customer_events"("product_id", "event_type") WHERE (product_id IS NOT NULL);

-- CreateIndex
CREATE INDEX "customer_events_search_term_idx" ON "customer_events"("search_term") WHERE (event_type = 'search');

-- CreateIndex
CREATE INDEX "customer_events_type_created_at_idx" ON "customer_events"("event_type", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "customer_events_checkout_once_idx" ON "customer_events"("user_id", "order_id") WHERE (event_type = 'checkout_completed');

-- CreateIndex
CREATE UNIQUE INDEX "customer_wishlist_user_product_key" ON "customer_wishlist"("user_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "households_join_code_key" ON "households"("join_code");

-- CreateIndex
CREATE INDEX "idx_quick_order_modes_user_id" ON "quick_order_modes"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_mode_product" ON "quick_order_mode_items"("mode_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_basket_items_household_id_product_id_key" ON "shared_basket_items"("household_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "razorpay_checkout_attempts_razorpay_order_id_key" ON "razorpay_checkout_attempts"("razorpay_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "razorpay_checkout_attempts_razorpay_payment_id_key" ON "razorpay_checkout_attempts"("razorpay_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "razorpay_checkout_attempts_order_id_key" ON "razorpay_checkout_attempts"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "razorpay_checkout_attempts_user_id_idempotency_key_key" ON "razorpay_checkout_attempts"("user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_assigned_delivery_partner_id_fkey" FOREIGN KEY ("assigned_delivery_partner_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_addresses" ADD CONSTRAINT "customer_addresses_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_events" ADD CONSTRAINT "customer_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_wishlist" ADD CONSTRAINT "customer_wishlist_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_wishlist" ADD CONSTRAINT "customer_wishlist_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "households" ADD CONSTRAINT "households_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "household_members" ADD CONSTRAINT "household_members_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "household_members" ADD CONSTRAINT "household_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quick_order_modes" ADD CONSTRAINT "quick_order_modes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quick_order_mode_items" ADD CONSTRAINT "quick_order_mode_items_mode_id_fkey" FOREIGN KEY ("mode_id") REFERENCES "quick_order_modes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_basket_items" ADD CONSTRAINT "shared_basket_items_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_basket_items" ADD CONSTRAINT "shared_basket_items_household_id_fkey" FOREIGN KEY ("household_id") REFERENCES "households"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_basket_items" ADD CONSTRAINT "shared_basket_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "razorpay_checkout_attempts" ADD CONSTRAINT "razorpay_checkout_attempts_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "razorpay_checkout_attempts" ADD CONSTRAINT "razorpay_checkout_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- =====================================================
-- CHECK CONSTRAINTS
-- Preserved from the original Supabase schema
-- =====================================================

-- Categories
ALTER TABLE "categories"
ADD CONSTRAINT "categories_name_nonempty"
CHECK (btrim("name") <> '');

-- Customer addresses
ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_area_nonempty"
CHECK (btrim("area") <> '');

ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_house_no_nonempty"
CHECK (btrim("house_no") <> '');

ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_id_nonempty"
CHECK (btrim("id") <> '');

ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_phone_number_nonempty"
CHECK (btrim("phone_number") <> '');

ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_recipient_name_nonempty"
CHECK (btrim("recipient_name") <> '');

ALTER TABLE "customer_addresses"
ADD CONSTRAINT "customer_addresses_tag_nonempty"
CHECK (btrim("tag") <> '');

-- Customer events
ALTER TABLE "customer_events"
ADD CONSTRAINT "customer_events_event_type_check"
CHECK ("event_type" IN (
    'product_view',
    'add_to_cart',
    'search',
    'checkout_completed'
));

ALTER TABLE "customer_events"
ADD CONSTRAINT "customer_events_payload_valid"
CHECK (
    (
        "event_type" IN ('product_view', 'add_to_cart')
        AND "product_id" IS NOT NULL
        AND "search_term" IS NULL
        AND "results_count" IS NULL
        AND "order_id" IS NULL
    )
    OR
    (
        "event_type" = 'search'
        AND "product_id" IS NULL
        AND "search_term" IS NOT NULL
        AND length("search_term") > 0
        AND "results_count" IS NOT NULL
        AND "results_count" >= 0
        AND "order_id" IS NULL
    )
    OR
    (
        "event_type" = 'checkout_completed'
        AND "product_id" IS NULL
        AND "search_term" IS NULL
        AND "results_count" IS NULL
        AND "order_id" IS NOT NULL
    )
);

-- Household members
ALTER TABLE "household_members"
ADD CONSTRAINT "household_members_member_role_check"
CHECK ("member_role" IN ('owner', 'member'));

-- Order items
ALTER TABLE "order_items"
ADD CONSTRAINT "order_items_quantity_check"
CHECK ("quantity" > 0);

ALTER TABLE "order_items"
ADD CONSTRAINT "order_items_unit_price_check"
CHECK ("unit_price" >= 0);

-- Orders
ALTER TABLE "orders"
ADD CONSTRAINT "orders_status_check"
CHECK ("status" IN (
    'placed',
    'preparing',
    'out_for_delivery',
    'delivered',
    'cancelled'
));

ALTER TABLE "orders"
ADD CONSTRAINT "orders_total_amount_check"
CHECK ("total_amount" >= 0);

ALTER TABLE "orders"
ADD CONSTRAINT "orders_payment_summary_check"
CHECK (
    (
        "payment_method" IS NULL
        AND "payment_status" IS NULL
    )
    OR
    (
        "payment_method" IS NOT NULL
        AND "payment_status" IS NOT NULL
        AND (
            (
                "payment_method" = 'COD'
                AND "payment_status" IN ('pending', 'paid')
            )
            OR
            (
                "payment_method" = 'razorpay'
                AND "payment_status" = 'paid'
            )
        )
    )
);

-- Products
ALTER TABLE "products"
ADD CONSTRAINT "products_price_positive_check"
CHECK ("price" > 0);

ALTER TABLE "products"
ADD CONSTRAINT "products_stock_quantity_check"
CHECK ("stock_quantity" >= 0);

-- Quick order mode items
ALTER TABLE "quick_order_mode_items"
ADD CONSTRAINT "quick_order_mode_items_quantity_check"
CHECK ("quantity" > 0);

-- Razorpay checkout attempts
ALTER TABLE "razorpay_checkout_attempts"
ADD CONSTRAINT "razorpay_checkout_attempts_amount_paise_check"
CHECK ("amount_paise" >= 100);

ALTER TABLE "razorpay_checkout_attempts"
ADD CONSTRAINT "razorpay_checkout_attempts_status_check"
CHECK ("status" IN ('reserved', 'completed', 'released'));

ALTER TABLE "razorpay_checkout_attempts"
ADD CONSTRAINT "razorpay_checkout_attempts_total_amount_check"
CHECK ("total_amount" >= 1);

-- Shared basket items
ALTER TABLE "shared_basket_items"
ADD CONSTRAINT "shared_basket_items_quantity_check"
CHECK ("quantity" > 0);