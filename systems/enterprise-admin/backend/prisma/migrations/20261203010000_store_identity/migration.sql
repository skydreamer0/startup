-- Composite keys in this migration also cover Prisma scalar-only edges (legacy nested create compatibility).

BEGIN;

CREATE TABLE stores (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    archived_at timestamp(3),
    UNIQUE (id, tenant_id),
    UNIQUE (tenant_id, code),
    CHECK (btrim(code) <> ''),
    CHECK (btrim(name) <> ''),
    CHECK ((code = 'PRIMARY') = (id = tenant_id)),
    FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
);

CREATE TABLE stock_locations (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    archived_at timestamp(3),
    UNIQUE (id, store_id, tenant_id),
    UNIQUE (tenant_id, store_id, code),
    CHECK (btrim(code) <> ''),
    CHECK (btrim(name) <> ''),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE terminals (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    archived_at timestamp(3),
    UNIQUE (id, store_id, tenant_id),
    UNIQUE (tenant_id, store_id, code),
    CHECK (btrim(code) <> ''),
    CHECK (btrim(name) <> ''),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE store_memberships (
    id text NOT NULL PRIMARY KEY,
    tenant_id text NOT NULL,
    store_id text NOT NULL,
    user_id text NOT NULL,
    revoked_at timestamp(3),
    UNIQUE (tenant_id, store_id, user_id),
    FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE CASCADE
);

-- Every V1 tenant was one workspace. Its primary store is an explicit 1:1 identity mapping.
INSERT INTO stores (id, tenant_id, code, name) SELECT id, id, 'PRIMARY', name FROM tenants;
INSERT INTO store_memberships (id, tenant_id, store_id, user_id)
SELECT id, tenant_id, tenant_id, id FROM users;
CREATE FUNCTION provision_primary_store() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO stores (id, tenant_id, code, name) VALUES (NEW.id, NEW.id, 'PRIMARY', NEW.name);
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_primary_store AFTER INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION provision_primary_store();
CREATE FUNCTION provision_primary_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO store_memberships (id, tenant_id, store_id, user_id) VALUES (NEW.id, NEW.tenant_id, NEW.tenant_id, NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER user_primary_membership AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION provision_primary_membership();

CREATE FUNCTION assign_v1_store() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.store_id := coalesce(NEW.store_id, NEW.tenant_id);
  RETURN NEW;
END $$;
CREATE FUNCTION assign_order_item_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent orders%ROWTYPE;
BEGIN
  SELECT * INTO STRICT parent FROM orders WHERE id = NEW.order_id;
  NEW.tenant_id := coalesce(NEW.tenant_id, parent.tenant_id);
  NEW.store_id := coalesce(NEW.store_id, parent.store_id);
  RETURN NEW;
END $$;

ALTER TABLE shifts ADD COLUMN store_id text;

UPDATE shifts SET store_id=tenant_id;

ALTER TABLE shifts ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE shifts ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON shifts FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE shifts ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE orders ADD COLUMN store_id text;

UPDATE orders SET store_id=tenant_id;

ALTER TABLE orders ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE orders ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE orders ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE order_items ADD COLUMN store_id text, ADD COLUMN tenant_id text;

UPDATE order_items i SET store_id=o.store_id, tenant_id=o.tenant_id FROM orders o WHERE i.order_id=o.id;

ALTER TABLE order_items ALTER COLUMN store_id SET NOT NULL, ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE order_items ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION assign_order_item_scope();

ALTER TABLE order_items ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE order_payments ADD COLUMN store_id text;

UPDATE order_payments SET store_id=tenant_id;

ALTER TABLE order_payments ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE order_payments ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON order_payments FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE order_payments ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE product_batches ADD COLUMN store_id text;

UPDATE product_batches SET store_id=tenant_id;

ALTER TABLE product_batches ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE product_batches ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON product_batches FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE product_batches ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE inventory_transactions ADD COLUMN store_id text;

UPDATE inventory_transactions SET store_id=tenant_id;

ALTER TABLE inventory_transactions ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON inventory_transactions FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE inventory_transactions ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE sale_batch_allocations ADD COLUMN store_id text;

UPDATE sale_batch_allocations SET store_id=tenant_id;

ALTER TABLE sale_batch_allocations ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE sale_batch_allocations ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON sale_batch_allocations FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE sale_batch_allocations ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE daily_settlements ADD COLUMN store_id text;

UPDATE daily_settlements SET store_id=tenant_id;

ALTER TABLE daily_settlements ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE daily_settlements ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON daily_settlements FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE daily_settlements ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE checkout_commands ADD COLUMN store_id text;

UPDATE checkout_commands SET store_id=tenant_id;

ALTER TABLE checkout_commands ALTER COLUMN store_id SET NOT NULL;

ALTER TABLE checkout_commands ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;

CREATE TRIGGER assign_store BEFORE INSERT ON checkout_commands FOR EACH ROW EXECUTE FUNCTION assign_v1_store();

ALTER TABLE checkout_commands ADD UNIQUE (id, store_id, tenant_id);

ALTER TABLE customers ADD UNIQUE (id, tenant_id);

ALTER TABLE suppliers ADD UNIQUE (id, tenant_id);

ALTER TABLE order_items ADD UNIQUE (id, order_id, store_id, tenant_id);

ALTER TABLE order_payments ADD UNIQUE (id, order_id, store_id, tenant_id);

ALTER TABLE inventory_transactions ADD UNIQUE (id, product_id, store_id, tenant_id);

ALTER TABLE product_batches ADD UNIQUE (id, product_id, store_id, tenant_id);

ALTER TABLE sale_batch_allocations ADD UNIQUE (id, product_id, store_id, tenant_id);

ALTER TABLE orders ADD FOREIGN KEY (customer_id, tenant_id) REFERENCES customers (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE orders ADD FOREIGN KEY (shift_id, store_id, tenant_id) REFERENCES shifts (id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE orders ADD FOREIGN KEY (sales_staff_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE shifts ADD FOREIGN KEY (staff_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE order_items ADD FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders (id, store_id, tenant_id) ON DELETE CASCADE;

ALTER TABLE order_items ADD FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE order_payments ADD FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders (id, store_id, tenant_id) ON DELETE CASCADE;

ALTER TABLE daily_settlements ADD FOREIGN KEY (shift_id, store_id, tenant_id) REFERENCES shifts (id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE product_batches ADD FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (product_id, tenant_id) REFERENCES products (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE inventory_transactions ADD FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE sale_batch_allocations ADD FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders (id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE sale_batch_allocations ADD FOREIGN KEY (batch_id, product_id, store_id, tenant_id) REFERENCES product_batches (id, product_id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE sale_batch_allocations ADD FOREIGN KEY (movement_id, product_id, store_id, tenant_id) REFERENCES inventory_transactions (id, product_id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE checkout_commands ADD FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders (id, store_id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE roles ADD UNIQUE (id, tenant_id);

ALTER TABLE user_roles
    ADD COLUMN tenant_id text;

UPDATE user_roles ur SET tenant_id = u.tenant_id FROM users u WHERE u.id = ur.user_id;

ALTER TABLE user_roles ALTER COLUMN tenant_id SET NOT NULL;

CREATE FUNCTION derive_role_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT coalesce(NEW.tenant_id, tenant_id) INTO STRICT NEW.tenant_id FROM users WHERE id=NEW.user_id;
  RETURN NEW;
END $$;
CREATE TRIGGER user_role_scope BEFORE INSERT ON user_roles FOR EACH ROW EXECUTE FUNCTION derive_role_tenant();

ALTER TABLE user_roles ADD FOREIGN KEY (user_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE CASCADE;

ALTER TABLE user_roles ADD FOREIGN KEY (role_id, tenant_id) REFERENCES roles (id, tenant_id) ON DELETE CASCADE;

ALTER TABLE order_items
    ADD COLUMN package_revision_id text,
    ADD COLUMN package_count integer,
    ADD COLUMN units_per_package integer,
    ADD COLUMN stock_unit_at_sale text,
    ADD COLUMN net_amount numeric(12,4),
    ADD COLUMN discount_rate_exact numeric(12,6);

ALTER TABLE order_items ADD FOREIGN KEY (package_revision_id, tenant_id) REFERENCES product_package_revisions (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE order_items ADD CHECK ((package_revision_id IS NULL AND package_count IS NULL AND units_per_package IS NULL AND stock_unit_at_sale IS NULL) OR (package_revision_id IS NOT NULL AND package_count IS NOT NULL AND package_count > 0 AND units_per_package IS NOT NULL AND units_per_package > 0 AND stock_unit_at_sale IS NOT NULL AND length(trim(stock_unit_at_sale)) > 0 AND quantity = package_count::bigint * units_per_package));

ALTER TABLE orders
    ADD COLUMN finance_policy_version text;

ALTER TABLE checkout_commands
    ADD COLUMN actor_id text,
    ADD COLUMN payload_version integer,
    ADD COLUMN result_version integer,
    ADD COLUMN expected_revision integer;

ALTER TABLE checkout_commands ADD FOREIGN KEY (actor_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE checkout_commands DROP CONSTRAINT checkout_commands_result_state_check;
ALTER TABLE checkout_commands ADD CONSTRAINT checkout_commands_result_state_check CHECK (
  (payload_version IS NULL AND actor_id IS NULL AND result_version IS NULL AND expected_revision IS NULL
    AND ((status='PENDING' AND order_id IS NULL AND result IS NULL AND completed_at IS NULL)
      OR (status='SUCCEEDED' AND order_id IS NOT NULL AND completed_at IS NOT NULL AND result IS NOT NULL
        AND jsonb_typeof(result)='object' AND result->>'id' IS NOT NULL AND result->>'id'=order_id)))
  OR (payload_version IS NOT NULL AND payload_version > 0 AND actor_id IS NOT NULL
    AND ((status='PENDING' AND result IS NULL AND completed_at IS NULL)
      OR (status='SUCCEEDED' AND result_version IS NOT NULL AND result_version > 0 AND completed_at IS NOT NULL
        AND result IS NOT NULL AND jsonb_typeof(result)='object')))
);

COMMIT;
