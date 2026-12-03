-- Existing approvals may identify a revision without recording how many packs
-- were counted. Leave those snapshots unknown; never recompute old postings.
ALTER TABLE receipt_approvals
    ADD COLUMN package_count integer,
    ADD COLUMN units_per_package integer,
    ADD COLUMN stock_unit_at_receipt text,
    ADD CONSTRAINT receipt_approval_package_snapshot CHECK (
        (package_count IS NULL AND units_per_package IS NULL AND stock_unit_at_receipt IS NULL)
        OR (package_revision_id IS NOT NULL AND package_count IS NOT NULL AND package_count > 0
            AND units_per_package IS NOT NULL AND units_per_package > 0
            AND stock_unit_at_receipt IS NOT NULL AND length(btrim(stock_unit_at_receipt)) > 0
            AND package_count::bigint * units_per_package = delivered)
    );
