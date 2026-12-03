// Used only inside the owned, disposable database created by store-scope-native.
// Inputs below are harness-generated UUIDs, never CLI, HTTP or database content.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import type { PrismaClient } from '@prisma/client';

export function legacyFixture(tenant: string, user: string, product: string) {
  const [customer, order, line, payment, command, pkg, rev, identifier] = Array.from({length:8}, () => randomUUID());
  const seed = `BEGIN;
    UPDATE products SET stock_unit_label='錠' WHERE id='${product}';
    INSERT INTO customers(id,tenant_id,updated_at) VALUES ('${customer}','${tenant}',now());
    INSERT INTO orders(id,tenant_id,customer_id,total_amount,updated_at) VALUES ('${order}','${tenant}','${customer}',6,now());
    INSERT INTO order_items(id,order_id,product_id,quantity,unit_price) VALUES ('${line}','${order}','${product}',3,2);
    INSERT INTO order_payments(id,tenant_id,order_id,method,amount) VALUES ('${payment}','${tenant}','${order}','CASH',6);
    INSERT INTO checkout_commands(id,tenant_id,kind,command_id,payload_hash,status,order_id,result,completed_at)
      VALUES ('${command}','${tenant}','POS_CHECKOUT','${command}',repeat('a',64),'SUCCEEDED','${order}',
      jsonb_build_object('id','${order}','memo','original/原始','amount','6.0000'),now());
    INSERT INTO product_packages(id,tenant_id,product_id) VALUES ('${pkg}','${tenant}','${product}');
    INSERT INTO product_package_revisions(id,tenant_id,package_id,revision,label,contents,units_per_package,identifier_count,source,reason,valid_from,actor_id)
      VALUES ('${rev}','${tenant}','${pkg}',1,'盒','三錠',3,1,'TEST_ONLY','TEST_ONLY','2000-01-01','${user}');
    INSERT INTO product_package_identifiers(id,tenant_id,revision_id,namespace,value)
      VALUES ('${identifier}','${tenant}','${rev}','MANUFACTURER','0000123');
    COMMIT;`;
  // Same original columns and ordering both sides. No output of body, actor
  // or IDs. This fixture deliberately has no historic package *on its sale*.
  const digest = `SELECT encode(sha256(convert_to(jsonb_build_array(
    (SELECT jsonb_build_array(id,order_id,product_id,quantity,unit_price,discount_rate) FROM order_items WHERE id='${line}'),
    (SELECT jsonb_build_array(id,tenant_id,kind,command_id,payload_hash,status,order_id,result,created_at,completed_at) FROM checkout_commands WHERE id='${command}'),
    (SELECT jsonb_build_array(id,tenant_id,order_id,method,amount) FROM order_payments WHERE id='${payment}'),
    (SELECT to_jsonb(r) FROM product_package_revisions r WHERE id='${rev}'),
    (SELECT to_jsonb(i) FROM product_package_identifiers i WHERE id='${identifier}'))::text, 'UTF8')), 'hex')`;
  return { line, order, rev, pkg, seed, digest };
}

export async function checkMigratedSale(db: PrismaClient, lineId: string, tenantId: string) {
  const row = await db.orderItem.findUniqueOrThrow({where:{id:lineId},
    select:{tenantId:true,storeId:true,packageRevisionId:true,packageCount:true,unitsPerPackage:true,stockUnitAtSale:true}});
  if (row.tenantId!==tenantId || row.storeId!==tenantId || row.packageRevisionId!==null
      || row.packageCount!==null || row.unitsPerPackage!==null || row.stockUnitAtSale!==null) {
    throw new Error('Legacy sale scope or unknown package history was not preserved');
  }
}

// A real competing connection holds the source row across the DB expiry.
// Do not assume a sleep produced contention: require observed wait_event=Lock
// and a pre-expiry query_start, then wait for the database's expiry instant.
export async function checkExpiryWhileLocked(db: PrismaClient, tenantId: string, productId: string, actorId: string,
  attempt: (revisionId:string) => Promise<unknown>) {
  const pkg=randomUUID(), rev=randomUUID();
  await db.$transaction(async tx=>{
    await tx.productPackage.create({data:{id:pkg,tenantId,productId}});
    await tx.$executeRaw`INSERT INTO product_package_revisions
      (id,tenant_id,package_id,revision,label,contents,units_per_package,identifier_count,source,reason,valid_from,valid_until,actor_id)
      VALUES (${rev},${tenantId},${pkg},1,'盒','一錠',1,1,'TEST_ONLY','TEST_ONLY',
       (clock_timestamp() AT TIME ZONE 'UTC')-interval '1 day',(clock_timestamp() AT TIME ZONE 'UTC')+interval '3 seconds',${actorId})`;
    await tx.productPackageIdentifier.create({data:{tenantId,revisionId:rev,namespace:'MANUFACTURER',value:rev}});
  });
  let outcome: Promise<unknown> | undefined;
  try {
    await db.$transaction(async locker=>{
      await locker.$queryRaw`SELECT id FROM product_package_revisions WHERE id=${rev} FOR UPDATE`;
      outcome=assert.rejects(attempt(rev),{statusCode:409}); outcome.catch(()=>{});
      for(let i=0;;i++) {
        // Use a separate owner query outside the locker's repeat stats snapshot.
        const [row]=await db.$queryRaw<{blocked:boolean}[]>`SELECT EXISTS (
          SELECT FROM pg_stat_activity a,product_package_revisions r WHERE r.id=${rev}
          AND a.usename='scope_runtime' AND a.wait_event_type='Lock' AND a.query LIKE '%FOR SHARE OF r,p%'
          AND a.query_start AT TIME ZONE 'UTC' < r.valid_until
        ) AS blocked`;
        if(row.blocked) break;
        assert.ok(i<100,'no observed pre-expiry lock wait');
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      await locker.$queryRaw`SELECT 1 AS done FROM pg_sleep(GREATEST(0,
        (SELECT extract(epoch FROM valid_until-(clock_timestamp() AT TIME ZONE 'UTC'))::float8
         FROM product_package_revisions WHERE id=${rev}))+0.01)`;
    });
  } finally { if(outcome) await outcome; }
}
