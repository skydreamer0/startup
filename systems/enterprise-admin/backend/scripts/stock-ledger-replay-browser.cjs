// Runs after store-day-browser's final stock assertions in its disposable PG15 database.
const assert = require('node:assert/strict');

module.exports = async function verifyReplay({admin,adminOrigin,db,f,expect}) {
  const tenantId = f.actor.tenantId;
  const diagnostic = await db.product.create({data:{tenantId,sku:'QA-REPLAY',name:'合成差異樣本',costPrice:1,retailPrice:1}});
  await admin.goto(adminOrigin+'/inventory/reconciliation');
  const legacy = admin.getByRole('region',{name:'庫存對帳表'});
  await expect(legacy).toContainText(diagnostic.sku);
  await db.store.create({data:{tenantId,code:'QA-SECOND',name:'合成第二店'}});
  const scopeResult = admin.waitForResponse(r => r.url().includes('/inventory/stock-reconciliation'));
  await admin.getByRole('button',{name:'更新本頁對帳'}).click();
  const scopeError = await scopeResult;
  assert.equal(scopeError.status(),409);
  assert.equal((await scopeError.json()).error.code,'RECONCILIATION_SCOPE_UNKNOWN');
  await expect(legacy).toHaveCount(0);
  await admin.getByRole('link',{name:'前往本店商品流水比對'}).click();
  const product = admin.getByLabel('商品',{exact:true});
  const panel = admin.getByRole('region',{name:'本店商品流水比對'});
  const compare = panel.getByRole('button',{name:'比對此商品流水'});
  const requests = [];
  admin.on('request',req => {if(req.url().includes('/ledger-replay/')) requests.push(req.url());});
  await product.selectOption(f.product.id);
  await expect(compare).toBeVisible();
  assert.equal(requests.length,0);
  await compare.click();
  await expect(panel.getByRole('status')).toContainText('各筆帳存與流水重建數量相符');
  const rows = panel.getByRole('row');
  await expect(rows).toHaveCount(3);
  for (const [disposition,units] of [['隔離','1'],['已放行','7']]) {
    const row = rows.filter({has:admin.getByRole('cell',{name:disposition,exact:true})});
    assert.deepEqual(await row.getByRole('cell').allTextContents(),['WAVE2-LOT','驗收庫位',disposition,units,units,'0']);
  }
  await product.selectOption(diagnostic.id);
  await expect(compare).toBeVisible();
  await expect(panel.getByRole('table')).toHaveCount(0);
  assert.equal(requests.length,1);
  await compare.click();
  await expect(panel.getByRole('status')).toContainText('UNKNOWN');
  // A separate synthetic projection without any physical entries exercises a non-zero difference.
  await db.stockBalance.create({data:{tenantId,storeId:tenantId,productId:diagnostic.id,disposition:'QUARANTINE',quantity:3}});
  await compare.click();
  await expect(panel.getByRole('status')).toContainText('帳存與流水重建數量有差異');
  assert.deepEqual(await rows.nth(1).getByRole('cell').allTextContents(),['未知批次','未知庫位','隔離','3','0','3']);
  const userRole = await db.userRole.findFirstOrThrow({where:{userId:f.actor.id}});
  const read = await db.permission.findUniqueOrThrow({where:{action_resource:{action:'read',resource:'products'}}});
  await db.rolePermission.delete({where:{roleId_permissionId:{roleId:userRole.roleId,permissionId:read.id}}});
  const revoked = admin.waitForResponse(r=>r.url().includes('/ledger-replay/'));
  await compare.click();
  assert.equal((await revoked).status(),403);
  await expect(panel.getByRole('alert')).toContainText('DENIED');
  await expect(panel.getByRole('table')).toHaveCount(0);
  console.log(JSON.stringify({scenario:'ledger-replay',legacyScope:409,matches:[['QUARANTINE','1'],['RELEASED','7']],
    empty:'UNKNOWN',difference:{stored:'3',rebuilt:'0',difference:'3'},revoked:403}));
};
