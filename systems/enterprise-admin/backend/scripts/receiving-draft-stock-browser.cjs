// Runs inside store-day-browser's isolated database, HTTP app and Chrome session.
const assert = require('node:assert/strict');
module.exports = async function receiveDraft({admin, adminOrigin, expect, post, f, line}) {
  await admin.setViewportSize({width:390,height:844});
  await admin.goto(adminOrigin + '/receiving');
  await admin.getByRole('button',{name:'新增私人草稿'}).click();
  await admin.getByRole('button',{name:'新增一行'}).click();
  const editor = admin.getByRole('region',{name:'收貨草稿明細'});
  await editor.getByRole('combobox').selectOption(f.product.id);
  for (const [label, value] of Object.entries({
    '實收單位（人工核對）':'片','實到數量':'8.00','待隔離數量':'1','批號':'WAVE2-LOT',
    '完整效期 YYYY-MM-DD':'2099-01-01','單位成本（原文，未入帳）':'10.0000',
  })) await editor.getByLabel(label,{exact:true}).fill(value);
  await editor.getByRole('button',{name:'核對此行資料'}).click();
  const saved = admin.waitForResponse(r => r.request().method()==='PUT' && r.url().includes('/receiving-drafts/'));
  await admin.getByRole('button',{name:'保存草稿'}).click();
  const saveResponse = await saved;
  assert(saveResponse.ok());
  const draft = (await saveResponse.json()).data;
  const headers = {authorization:await saveResponse.request().headerValue('authorization')};
  const link = admin.getByRole('link',{name:'辦理第 1 行收貨 · WAVE2-LOT'});
  await link.click();
  const approvalButton = admin.getByRole('button',{name:'核准到貨分配',exact:true});
  async function approve() {
    await admin.getByLabel('訂購行',{exact:true}).selectOption(line);
    assert.equal(await admin.getByLabel('本次到貨',{exact:true}).inputValue(),'8');
    assert(await admin.getByLabel('批號',{exact:true}).evaluate(node => node.readOnly));
    await admin.getByLabel('合格放行',{exact:true}).fill('7');
    return post('核准到貨分配','receipt-approvals');
  }
  const prior = await approve();
  const updated = await admin.request.put(saveResponse.url(), {headers, data:{
    expectedRevision:draft.revision,payload:{...draft.payload,title:'已複核的草稿'},
  }});
  assert.equal(updated.status(),200);
  await admin.getByLabel('已核准到貨').selectOption(prior);
  const deliveryButton = admin.getByRole('button',{name:'收貨過帳',exact:true});
  const stale = admin.waitForResponse(r => r.request().method()==='POST' && r.url().endsWith('/deliveries'));
  await deliveryButton.click();
  assert.equal((await stale).status(),409);
  await expect(admin.getByRole('alert')).toContainText('CONFLICT');
  await expect(approvalButton).toHaveCount(0);
  await admin.getByRole('link',{name:'返回私人收貨草稿'}).click();
  await link.click();
  await expect(admin.getByRole('heading',{name:/第 1 行 · 版本 2/})).toBeVisible();
  const approval = await approve();
  await admin.getByLabel('已核准到貨').selectOption(approval);
  const committed = admin.waitForResponse(r => r.request().method()==='POST' && r.url().endsWith('/deliveries'));
  const id = await post('收貨過帳','deliveries');
  const delivery = await committed;
  const replay = await admin.request.post(delivery.url(), {headers,data:delivery.request().postDataJSON()});
  assert.equal(replay.status(),200);
  assert.equal((await replay.json()).data.id,id);
  await admin.reload();
  await expect(admin.getByText('這一草稿行已過帳。')).toBeVisible();
  assert(await admin.getByRole('button',{name:'核准到貨分配',exact:true}).isDisabled());
  console.log(JSON.stringify({scenario:'private-draft-to-stock',viewport:390,draftId:draft.id,lineId:draft.payload.lines[0].id,
    staleApproval:prior,staleStatus:409,approvedRevision:2,approval,delivery:id,replayStatus:200}));
  await admin.setViewportSize({width:1280,height:720});
  await admin.goto(adminOrigin+'/inventory/operations');
  await admin.getByLabel('商品',{exact:true}).selectOption(f.product.id);
};
