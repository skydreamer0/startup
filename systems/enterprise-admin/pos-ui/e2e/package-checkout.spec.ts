import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { PrismaClient } from '../../backend/node_modules/@prisma/client';
import { syntheticDatabaseUrl } from '../../backend/src/__tests__/helpers/checkout-http-fixture';
import { checkoutHttpHarness } from './helpers/checkout-http-harness';

test('mixed selected pack and loose sale survives a lost response, restart and original command lookup', async ({page},info) => {
  const api = await checkoutHttpHarness('package', name => info.outputPath(name), false);
  const url = syntheticDatabaseUrl(process.env.POS_HTTP_RECOVERY_DATABASE_URL!);
  url.pathname = '/' + api.databaseName;
  const db = new PrismaClient({datasourceUrl:url.href});
  try {
    const {tenantId,productId,staffId,employeeCode} = api.fixture;
    await db.product.update({where:{id:productId},data:{stockUnitLabel:'片'}});
    const packageId = randomUUID();
    const createRevision = (revision: number) => db.$transaction(async tx => {
      if (revision === 1) await tx.productPackage.create({data:{id:packageId,tenantId,productId}});
      else await tx.productPackage.update({where:{id:packageId},data:{revision}});
      const rev = await tx.productPackageRevision.create({data:{tenantId,packageId,revision,
        label:'測試盒',contents:'兩片',unitsPerPackage:2,identifierCount:1,source:'TEST_ONLY',reason:'TEST_ONLY',
        validFrom:new Date('2020-01-01'),actorId:staffId}});
      await tx.productPackageIdentifier.create({data:{tenantId,revisionId:rev.id,namespace:'MANUFACTURER',value:'000002'}});
      return rev;
    });
    const stale = await createRevision(1);
    await page.setViewportSize({width:390,height:844});
    await page.goto(api.uiOrigin+'/login');
    await page.getByTestId('login-employee-code-input').fill(employeeCode);
    await page.getByTestId('login-submit-button').click();
    async function selectBox() {
      await page.getByRole('button',{name:'包裝查找',exact:true}).click();
      await page.getByLabel('原始識別碼').fill('000002');
      await page.getByRole('button',{name:'查找完全相符包裝'}).click();
      await page.getByRole('button').filter({hasText:'測試盒'}).click();
      await expect(page.getByText('已加入 1 個 測試盒：2 片。')).toBeVisible();
      await page.getByRole('button',{name:'關閉包裝查找'}).click();
    }
    await selectBox();
    await page.getByTestId('product-card-'+productId).click();
    await expect(page.getByText('散裝 1 單位')).toBeVisible();
    await db.productPackageRevision.update({where:{id:stale.id},data:{retiredAt:new Date(),retiredById:staffId,retirementReason:'TEST_ONLY'}});
    const failed = page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/pos/package-checkouts'));
    await page.getByTestId('cart-checkout-button').click();
    await page.getByTestId('payment-tendered-input').fill('300');
    await page.getByTestId('payment-confirm-button').click();
    const rejection = await failed;
    expect(rejection.status()).toBe(409);
    expect((await rejection.json()).error).toMatchObject({code:'PACKAGE_REVISION_UNAVAILABLE',command:{outcomeStatus:'REJECTED'}});
    await expect(page.getByText('包裝版本或換算已不適用，購物車已保留。請移除原包裝後重新選取。')).toBeVisible();
    expect(await db.order.count()).toBe(0);
    expect((await db.product.findUniqueOrThrow({where:{id:productId}})).stockQuantity).toBe(5);
    await page.getByRole('button',{name:'移除一包 測試盒'}).click();
    const revision = await createRevision(2);
    await selectBox();
    await expect(page.getByText('散裝 1 單位')).toBeVisible();
    const command = page.waitForRequest(req=>req.method()==='POST' && req.url().endsWith('/pos/package-checkouts'));
    // Forward the genuine checkout once and discard only the committed reply.
    let record!: (reply: {status:number;body:string}) => void;
    const reply = new Promise<{status:number;body:string}>(resolve => {record=resolve;});
    await page.route('**/pos/package-checkouts', async route => {
      const response = await route.fetch();
      record({status:response.status(),body:await response.text()});
      await route.abort('connectionreset');
    }, {times:1});
    await page.getByTestId('cart-checkout-button').click();
    await page.getByTestId('payment-tendered-input').fill('300');
    await page.getByTestId('payment-confirm-button').click();
    const wire = await reply;
    expect(wire.status,wire.body).toBe(201);
    const body = (await command).postDataJSON();
    expect(body.commandId).not.toBe(rejection.request().postDataJSON().commandId);
    expect(body).toMatchObject({payloadVersion:2,cartItems:[
      {productId,quantity:2,packageRevisionId:revision.id,packageCount:1}, {productId,quantity:1},
    ]});
    const recovery = page.getByTestId('checkout-recovery');
    await expect(recovery).toContainText('尚未確認結帳結果');
    await api.restartApi();
    await page.reload();
    await expect(recovery).toContainText(body.commandId);
    const lookup = page.waitForResponse(r=>r.url().endsWith('/pos/package-checkouts/'+body.commandId));
    await recovery.getByRole('button',{name:'查詢原訂單'}).click();
    const receipt = (await (await lookup).json()).data;
    await expect(page.getByTestId('receipt-modal')).toContainText(receipt.result.orderNumber);
    const facts = await db.orderItem.findMany({where:{orderId:receipt.result.id},orderBy:{quantity:'desc'}});
    expect(facts).toMatchObject([{quantity:2,packageRevisionId:revision.id,packageCount:1,unitsPerPackage:2,stockUnitAtSale:'片'},
      {quantity:1,packageRevisionId:null,packageCount:null,unitsPerPackage:null}]);
    expect(await db.order.count()).toBe(1);
    expect(await db.orderPayment.count()).toBe(1);
    expect((await db.product.findUniqueOrThrow({where:{id:productId}})).stockQuantity).toBe(2);
    console.log(JSON.stringify({scenario:'package-recovery',commandId:body.commandId,orderId:receipt.result.id,
      rejectedRevision:1,acceptedRevision:2,packageCount:1,unitsPerPackage:2,looseUnits:1,stockAfter:2,payloadHash:receipt.payloadHash}));
  } finally {await db.$disconnect(); await api.close();}
});
