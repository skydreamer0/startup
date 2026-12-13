// Characterize existing export/legacy contracts. Do not reinterpret legacy UTC values as store dates.
import assert from 'node:assert/strict';
import type { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import request from 'supertest';
import app from '../src/app';

export async function verifyReadContracts(owner: PrismaClient, tenantId:string, customerId:string, actorId:string, token:string) {
    const api = (path:string) => request(app).get('/api/v1/admin'+path).set('Authorization','Bearer '+token);
    const boundary='2024-02-29T16:00:00.000Z'; // Mar 1 midnight, Taipei
    const csv = await api('/orders/export/csv').query({start:boundary,end:boundary}).expect(200);
    const csvRows=csv.text.trim().split(/\r?\n/).slice(1);
    assert.equal(csvRows.length,2);
    assert(csvRows.every((s:string)=>s.endsWith('2024-02-29')));
    const xlsx = await api('/excel/export/orders').query({from:boundary,to:boundary}).buffer(true)
        .parse((res,callback)=>{const chunks:Buffer[]=[];res.on('data',x=>chunks.push(Buffer.from(x)));res.on('end',()=>callback(null,Buffer.concat(chunks)));}).expect(200);
    const wb=new ExcelJS.Workbook();await wb.xlsx.load(xlsx.body);
    const sheet=wb.getWorksheet('Orders')!;
    assert.equal(sheet.actualRowCount,3);
    for(const row of [2,3]) assert.equal(sheet.getCell(row,10).value,boundary);
    // Legacy settlement stores caller's instant, not the DATE business label. Read-only through HTTP.
    const shift=await owner.shift.create({data:{tenantId,staffId:actorId,openingCash:0}});
    for(const ms of [-1,0]) await owner.dailySettlement.create({data:{tenantId,shiftId:shift.id,date:new Date(Date.parse(boundary)+ms)}});
    const legacy=await api('/daily-settlements').query({startDate:boundary,endDate:boundary}).expect(200);
    assert.deepEqual(legacy.body.data.map((x:{date:string})=>x.date),[boundary]);
    const legacyCreate=(date:string)=>request(app).post('/api/v1/admin/daily-settlements')
        .set('Authorization','Bearer '+token).send({shiftId:shift.id,date,totalSales:0,totalOrders:0});
    await legacyCreate('2024-03-10').expect(400);
    const labelIso='2024-03-10T00:00:00.000Z';
    const written=(await legacyCreate(labelIso).expect(201)).body.data;
    assert.equal(written.date,labelIso);
    assert.equal((await api('/daily-settlements/'+written.id).expect(200)).body.data.date,labelIso);
    // Query the real "today" endpoint with two inclusions and two exclusions; fixture amounts are not a policy oracle.
    const utcDateAtTaipei = new Date(Date.now()+8*3600_000).toISOString().slice(0,10);
    const start=Date.parse(utcDateAtTaipei+'T00:00:00+08:00'),end=start+86400_000;
    const inDay:string[]=[];
    for(const t of [start-1,start,end-1,end]){
        const x=await owner.order.create({data:{tenantId,customerId,createdAt:new Date(t),totalAmount:'0'}});
        if(t>=start && t<end) inDay.push(x.id);
    }
    const today=await api('/pos/orders/today').expect(200);
    assert.deepEqual(today.body.data.map((x:{id:string})=>x.id).sort(),inDay.sort());
    return {csvUtcDate:true,excelIsoInstant:true,legacyReadInstant:true,legacyDateCarrierReadBack:true,todayIncludesStartExcludesEnd:true,shiftId:shift.id};
}
