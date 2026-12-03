BEGIN;

ALTER TABLE inventory_transactions
    ADD COLUMN stock_location_id text,
    ADD COLUMN source_type text,
    ADD COLUMN source_id text,
    ADD COLUMN source_revision text,
    ADD COLUMN command_id text,
    ADD COLUMN actor_id text,
    ADD COLUMN reason text,
    ADD COLUMN reversal_of text;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (actor_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (reversal_of, product_id, store_id, tenant_id) REFERENCES inventory_transactions (id, product_id, store_id, tenant_id) ON DELETE RESTRICT;

CREATE TABLE stock_entries (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text,
    product_id text NOT NULL,
    batch_id text,
    disposition "BatchStockStatus" NOT NULL,
    delta integer NOT NULL,
    movement_id text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (delta <> 0),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (movement_id, product_id, store_id, tenant_id) REFERENCES inventory_transactions (id, product_id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE stock_balances (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text,
    product_id text NOT NULL,
    batch_id text,
    disposition "BatchStockStatus" NOT NULL,
    quantity integer NOT NULL,
    reserved integer NOT NULL DEFAULT 0,
    CHECK (quantity >= 0 AND reserved BETWEEN 0 AND quantity),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX stock_balances_scope_key ON stock_balances (tenant_id, store_id, stock_location_id, product_id, batch_id, disposition) NULLS NOT DISTINCT;

-- Capture only the observed legacy lot balance. Its bin, earlier cost layers and events are unknown.
INSERT INTO stock_balances (id, tenant_id, store_id, product_id, batch_id, disposition, quantity)
SELECT id, tenant_id, store_id, product_id, id, status, quantity FROM product_batches WHERE quantity > 0;

CREATE TABLE receipt_cost_layers (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text NOT NULL,
    product_id text NOT NULL,
    batch_id text NOT NULL,
    movement_id text NOT NULL,
    quantity integer NOT NULL,
    unit_cost numeric(12,4) NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (quantity > 0),
    CHECK (unit_cost >= 0),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (movement_id, product_id, store_id, tenant_id) REFERENCES inventory_transactions (id, product_id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE purchase_lines (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text NOT NULL,
    product_id text NOT NULL,
    supplier_id text,
    ordered_quantity integer NOT NULL,
    delivered_quantity integer NOT NULL DEFAULT 0,
    revision integer NOT NULL DEFAULT 1,
    actor_id text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (id, store_id, tenant_id),
    UNIQUE (id, stock_location_id, store_id, tenant_id),
    CHECK (ordered_quantity > 0),
    CHECK (delivered_quantity BETWEEN 0 AND ordered_quantity),
    CHECK (revision > 0),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (supplier_id, tenant_id) REFERENCES suppliers (id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE receipt_approvals (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text NOT NULL,
    purchase_line_id text NOT NULL,
    line_revision integer NOT NULL,
    batch_number text NOT NULL,
    expiry_date timestamp(3) NOT NULL,
    unit_cost numeric(12,4) NOT NULL,
    delivered integer NOT NULL,
    released integer NOT NULL,
    quarantined integer NOT NULL,
    pending integer NOT NULL,
    rejected integer NOT NULL,
    approved_by text NOT NULL,
    source_revision text NOT NULL,
    package_revision_id text,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (id, store_id, tenant_id),
    UNIQUE (id, purchase_line_id, stock_location_id, store_id, tenant_id),
    CHECK (unit_cost >= 0 AND line_revision > 0),
    CHECK (delivered > 0 AND least(released, quarantined, pending, rejected) >= 0),
    CHECK (delivered = released::bigint + quarantined + pending + rejected),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (purchase_line_id, stock_location_id, store_id, tenant_id) REFERENCES purchase_lines (id, stock_location_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (approved_by, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (package_revision_id, tenant_id) REFERENCES product_package_revisions (id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE receipt_deliveries (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text NOT NULL,
    purchase_line_id text NOT NULL,
    approval_id text NOT NULL,
    movement_id text,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (purchase_line_id, stock_location_id, store_id, tenant_id) REFERENCES purchase_lines (id, stock_location_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (approval_id, purchase_line_id, stock_location_id, store_id, tenant_id) REFERENCES receipt_approvals (id, purchase_line_id, stock_location_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (movement_id, store_id, tenant_id) REFERENCES inventory_transactions (id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX receipt_deliveries_approval_id_key ON receipt_deliveries (approval_id);

CREATE TABLE physical_returns (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    stock_location_id text NOT NULL,
    product_id text NOT NULL,
    allocation_id text NOT NULL,
    batch_id text,
    quantity integer NOT NULL,
    released_quantity integer NOT NULL DEFAULT 0,
    movement_id text NOT NULL,
    created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (id, store_id, tenant_id),
    CHECK (quantity > 0 AND released_quantity BETWEEN 0 AND quantity),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (stock_location_id, store_id, tenant_id) REFERENCES stock_locations (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (allocation_id, product_id, store_id, tenant_id) REFERENCES sale_batch_allocations (id, product_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (movement_id, product_id, store_id, tenant_id) REFERENCES inventory_transactions (id, product_id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE refund_facts (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    order_id text NOT NULL,
    order_item_id text NOT NULL,
    payment_id text NOT NULL,
    actor_id text NOT NULL,
    command_id text NOT NULL,
    amount numeric(12,4) NOT NULL,
    quantity integer NOT NULL,
    method text NOT NULL,
    currency text NOT NULL,
    policy_version text NOT NULL,
    reason text NOT NULL,
    occurred_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    business_date date NOT NULL,
    UNIQUE (id, store_id, tenant_id),
    UNIQUE (tenant_id, command_id),
    CHECK (quantity > 0),
    CHECK (amount > 0),
    CHECK (btrim(reason) <> ''),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders (id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (order_item_id, order_id, store_id, tenant_id) REFERENCES order_items (id, order_id, store_id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (payment_id, order_id, store_id, tenant_id) REFERENCES order_payments (id, order_id, store_id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE store_day_closes (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    business_date date NOT NULL,
    actor_id text NOT NULL,
    recorded_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    snapshot jsonb NOT NULL,
    UNIQUE (tenant_id, store_id, business_date),
    CHECK (jsonb_typeof(snapshot)='object'),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT
);

CREATE INDEX ON stock_entries (tenant_id, store_id, product_id, batch_id);

CREATE INDEX ON stock_entries (movement_id);

CREATE INDEX ON receipt_cost_layers (tenant_id, store_id, batch_id);

CREATE INDEX ON refund_facts (tenant_id, store_id, business_date);

CREATE INDEX ON physical_returns (tenant_id, store_id, allocation_id);

CREATE FUNCTION reject_posted_fact_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'posted facts are immutable' USING ERRCODE='23514';
END $$;
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['stock_entries','receipt_cost_layers','refund_facts','receipt_approvals','receipt_deliveries','store_day_closes'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_fact BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION reject_posted_fact_mutation()', table_name);
  END LOOP;
END $$;

COMMIT;
