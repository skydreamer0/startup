// PostgreSQL migration controls for the report branch without installing the
// sibling move writer. These rollback-only fixtures never call a live service.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

const [bin] = process.argv.slice(2);
await isolated(bin, async ({cluster, backend}) => {
  assert(!existsSync(join(backend, '.env')));
  const pg = await cluster('moves'), db = 'posted_moves_synthetic';
  await pg.create(db);
  await pg.migrate(db);
  const missing = { version: 1, reason: 'COST_UNPROVEN' };
  const known = { version: 1, unitCost: '10.0001', amount: '30.0003', sourceMovements: ['receipt'] };
  const sold = { version: 1, unitCost: '10.0001', amount: '20.0002', bins: [
    { locationId: 'B', unitCost: '10.0001', quantity: 2, sourceMovements: ['move'] },
  ] };
  // Test the exact immutable decoder on synthetic snapshots without changing
  // a single posted record or disabling any database constraint.
  const malformed = [
    { version: 1, unitCost: '10.0001', amount: '30.0003' }, missing,
    ...[[], {}, ['receipt','receipt'], ['z','a'], [null], [2], ['']].map(sourceMovements => ({ ...known, sourceMovements })),
    ...['text', 'NaN', '-1', '1e10', '1.00001', '999999999', 10.0001].map(unitCost => ({ ...known, unitCost })),
    { ...known, amount: '30.0002' }, { ...known, version: 2 }, { ...known, extra: 0 },
  ];
  const controls = JSON.stringify([known,...malformed]);
  const decoded = await pg.sql(db, `
    SELECT jsonb_agg(pharmacy_move_unit_cost(entry,3)::text ORDER BY n)
    FROM jsonb_array_elements($cases$${controls}$cases$::jsonb) WITH ORDINALITY AS examples(entry,n)`);
  assert.deepEqual(JSON.parse(decoded), ['10.0001', ...malformed.map(() => null)]);
  console.log('POSTED_MOVE_SNAPSHOT', malformed.length);
  for (const variant of ['paired', 'lost-layer', 'lost-leg', 'unconfirmed-command', 'mixed-prices', 'same-source', 'chain', 'broken-origin', 'later-receipt']) {
    const mixed = variant === 'mixed-prices';
    const unpriced = mixed || variant === 'lost-layer';
    const chain = ['chain','broken-origin','later-receipt'].includes(variant);
    const bin = chain ? 'C' : 'B';
    const response = await pg.sql(db, `
      BEGIN;
      SET LOCAL pharmacy.ledger_writer='2';
      INSERT INTO tenants (id,name,slug) VALUES ('t','Synthetic bin transfer','test-move');
      INSERT INTO users (id,tenant_id,password_hash,full_name,email,updated_at)
        VALUES ('actor','t','unused','Fixture','synthetic@example.invalid',now());
      INSERT INTO stock_locations (id,tenant_id,store_id,code,name)
        VALUES ('A','t','t','A','Source'),('B','t','t','B','Destination'),('C','t','t','C','Forward');
      INSERT INTO products (id,tenant_id,sku,name,stock_quantity,cost_price,retail_price,updated_at)
        VALUES ('p','t','SKU','Synthetic product',5,888,100,now());
      INSERT INTO product_batches (id,tenant_id,product_id,batch_number,quantity,status,expiry_date,cost_price)
        VALUES ('b','t','p','lot',5,'RELEASED','2099-01-01',777);
      INSERT INTO stock_balances (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,quantity,reserved)
        VALUES ('ba','t','t','A','p','b','RELEASED',4,1),('bb','t','t','B','p','b','RELEASED',1,0);
      INSERT INTO inventory_transactions (id,tenant_id,store_id,product_id,batch_id,stock_location_id,type,
          quantity,source_type,source_id,cost_price_at_receipt)
        VALUES ('receipt','t','t','p','b','A','IN',${mixed ? 6 : 7},'RECEIPT_DELIVERY','r1',10.0001)
          ${mixed ? ",('extra','t','t','p','b','A','IN',1,'RECEIPT_DELIVERY','r2',11.0001)" : ''};
      INSERT INTO stock_entries (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,movement_id,delta)
        SELECT 'entry-'||id,'t','t','A','p','b','RELEASED',id,quantity FROM inventory_transactions;
      INSERT INTO receipt_cost_layers (id,tenant_id,store_id,stock_location_id,product_id,batch_id,movement_id,quantity,unit_cost)
        SELECT 'layer-'||id,'t','t','A','p','b',id,quantity,cost_price_at_receipt FROM inventory_transactions
        WHERE ${variant === 'lost-layer' ? 'false' : 'true'};
      INSERT INTO checkout_commands (id,tenant_id,store_id,actor_id,kind,command_id,payload_hash,payload_version,result_version,expected_revision)
        VALUES ('cmd','t','t','actor','STOCK_MOVE','00000000-0000-4000-8000-000000000001',repeat('a',64),2,2,0);
      INSERT INTO inventory_transactions (id,tenant_id,store_id,product_id,batch_id,stock_location_id,reference_id,type,
          quantity,source_type,actor_id,command_id,source_id,source_revision,reason,transfer_cost_evidence)
        SELECT 'move','t','t','p','b','A','B','LOCATION_TRANSFER',3,'STOCK_MOVE','actor',command_id,command_id,
          payload_hash,'test move','{"amount":"999"}' FROM checkout_commands WHERE id='cmd';
      INSERT INTO stock_entries (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,movement_id,delta)
        VALUES ('to','t','t','B','p','b','RELEASED','move',3)
          ${variant === 'lost-leg' ? '' : ",('from','t','t','A','p','b','RELEASED','move',-3)"};
      UPDATE checkout_commands SET status='SUCCEEDED',completed_at=now(),
        result='{"movementId":"move","productId":"p","batchId":"b","fromLocationId":"A","toLocationId":"B","quantity":3}'
        WHERE id='cmd' AND ${variant === 'unconfirmed-command' ? 'false' : 'true'};
      INSERT INTO inventory_transactions (id,tenant_id,store_id,product_id,batch_id,stock_location_id,reference_id,type,
          quantity,source_type,actor_id,source_id,reason)
        SELECT 'extra-move','t','t','p','b','A','B','LOCATION_TRANSFER',3,'STOCK_MOVE','actor',command_id,'orphan'
          FROM checkout_commands WHERE id='cmd' AND ${variant === 'same-source' ? 'true' : 'false'};
      ${chain ? `
        UPDATE stock_balances SET quantity=0 WHERE id='bb';
        INSERT INTO stock_balances (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,quantity,reserved)
          VALUES ('bc','t','t','C','p','b','RELEASED',1,0);
        INSERT INTO checkout_commands (id,tenant_id,store_id,actor_id,kind,command_id,payload_hash,payload_version,result_version,expected_revision)
          VALUES ('next','t','t','actor','STOCK_MOVE','00000000-0000-4000-8000-000000000002',repeat('b',64),2,2,0);
        INSERT INTO inventory_transactions (id,tenant_id,store_id,product_id,batch_id,stock_location_id,reference_id,type,
            quantity,source_type,actor_id,command_id,source_id,source_revision,reason)
          SELECT 'forward','t','t','p','b','B','C','LOCATION_TRANSFER',3,'STOCK_MOVE','actor',command_id,command_id,
            payload_hash,'second move' FROM checkout_commands WHERE id='next';
        INSERT INTO stock_entries (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,movement_id,delta)
          VALUES ('dest','t','t','C','p','b','RELEASED','forward',3),('src','t','t','B','p','b','RELEASED','forward',-3);
        UPDATE checkout_commands SET status='SUCCEEDED',completed_at=now(),
          result='{"movementId":"forward","productId":"p","batchId":"b","fromLocationId":"B","toLocationId":"C","quantity":3}'
          WHERE id='next';
      ` : ''}
      ${variant === 'broken-origin' ? `
        -- The two immutable transfers still exist. Only the inbound layer
        -- has become ambiguous in this synthetic restoration.
        INSERT INTO receipt_cost_layers (id,tenant_id,store_id,stock_location_id,product_id,batch_id,movement_id,quantity,unit_cost)
          VALUES ('duplicate','t','t','A','p','b','receipt',7,13);
      ` : ''}
      ${variant === 'later-receipt' ? `
        INSERT INTO inventory_transactions (id,tenant_id,store_id,product_id,batch_id,stock_location_id,type,
            quantity,source_type,source_id,cost_price_at_receipt)
          VALUES ('later','t','t','p','b','A','IN',1,'RECEIPT_DELIVERY','r3',99);
        INSERT INTO stock_entries (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,movement_id,delta)
          VALUES ('later-credit','t','t','A','p','b','RELEASED','later',1);
        INSERT INTO receipt_cost_layers (id,tenant_id,store_id,stock_location_id,product_id,batch_id,movement_id,quantity,unit_cost)
          VALUES ('later-layer','t','t','A','p','b','later',1,99);
        UPDATE products SET stock_quantity=stock_quantity+1 WHERE id='p';
        UPDATE product_batches SET quantity=quantity+1 WHERE id='b';
        UPDATE stock_balances SET quantity=quantity+1 WHERE id='ba';
      ` : ''}
      INSERT INTO customers (id,tenant_id,updated_at) VALUES ('c','t',now());
      INSERT INTO orders (id,tenant_id,customer_id,total_amount,status,updated_at) VALUES ('o','t','c',200,'completed',now());
      INSERT INTO order_items (id,order_id,product_id,quantity,unit_price) VALUES ('i','o','p',2,100);
      INSERT INTO inventory_transactions (id,tenant_id,product_id,type,quantity,source_type,source_id,reference_id)
        VALUES ('sale','t','p','OUT',2,'SALE','i','o');
      INSERT INTO stock_entries (id,tenant_id,store_id,stock_location_id,product_id,batch_id,disposition,movement_id,delta)
        VALUES ('sold','t','t','${bin}','p','b','RELEASED','sale',-2);
      INSERT INTO sale_batch_allocations (id,tenant_id,product_id,batch_id,movement_id,order_id,order_item_id,
          quantity,expiry_date_at_sale,cost_evidence) VALUES ('a','t','p','b','sale','o','i',2,'2099-01-01','{"amount":"999"}');
      SELECT jsonb_build_object('move',transfer_cost_evidence,'sale',cost_evidence,
        'next',(SELECT transfer_cost_evidence FROM inventory_transactions WHERE id='forward')) FROM inventory_transactions m
        CROSS JOIN sale_batch_allocations a WHERE m.id='move' AND a.id='a';
      ROLLBACK;
    `);
    const resold = { ...sold, bins: [{ ...sold.bins[0], locationId: 'C', sourceMovements: ['forward'] }] };
    assert.deepEqual(JSON.parse(response), {
      move: unpriced ? missing : known,
      next: chain ? { ...known, sourceMovements: ['move'] } : null,
      sale: variant === 'paired' ? sold : chain && variant !== 'broken-origin' ? resold : missing,
    }, variant);
    assert.equal(await pg.sql(db, "SELECT count(*) FROM tenants WHERE id='t'"), '0');
    console.log('POSTED_MOVE_COST', variant);
  }
});
console.log('POSTED_MOVE_COST_CLEANUP');
