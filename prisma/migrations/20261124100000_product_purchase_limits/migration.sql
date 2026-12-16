ALTER TABLE public.products
ADD COLUMN max_purchase_quantity INTEGER;

ALTER TABLE public.products
ADD CONSTRAINT products_max_purchase_quantity_positive
CHECK (max_purchase_quantity IS NULL OR max_purchase_quantity > 0);
