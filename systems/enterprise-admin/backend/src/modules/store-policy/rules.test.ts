import { describe,expect,it } from 'vitest';
import { checkRefundWindow,policyRules,proposalDefaults } from './rules';
describe('owner approved single store trial',()=>{
 const sale='2026-12-01';
 it('includes purchase date and day seven in Taipei, expires precisely at midnight on day eight',()=>{
  expect(checkRefundWindow(proposalDefaults,sale,new Date('2026-12-07T15:59:59Z'),'SUPERVISOR','理由')).toBe(false);
  expect(()=>checkRefundWindow(proposalDefaults,sale,new Date('2026-12-07T16:00:00Z'),'SUPERVISOR','理由')).toThrow();
  expect(checkRefundWindow(proposalDefaults,sale,new Date('2026-12-07T16:00:00Z'),'OWNER','例外理由')).toBe(true);
 });
 it('makes manager status, exception reason and the sale date material',()=>{
  expect(()=>checkRefundWindow(proposalDefaults,sale,new Date('2026-12-07T16:00:00Z'),'OWNER',' ')).toThrow();
  expect(()=>checkRefundWindow(proposalDefaults,sale,new Date('2026-12-03T00:00:00Z'),null,'有理由')).toThrow();
  expect(()=>checkRefundWindow(proposalDefaults,sale,new Date('2026-11-29T00:00:00Z'),'OWNER','理由')).toThrow();
 });
 it('honors the enrolled window and can expressly disallow late exceptions',()=>{
  const p=policyRules.parse({...proposalDefaults,refund:{...proposalDefaults.refund,windowDays:1,afterWindow:'DENY'}});
  expect(()=>checkRefundWindow(p,sale,new Date('2026-12-02T00:00:00Z'),'OWNER','理由')).toThrow();
 });
 it('rejects unsupported approvals and release/split/rounding instructions',()=>{
  for(const patch of [{returns:{destination:'SELLABLE',release:true}},
   {refund:{...proposalDefaults.refund,tender:'MIXED'}},{isActivated:true},{closing:{...proposalDefaults.closing,overnight:true}}])
   expect(policyRules.safeParse({...proposalDefaults,...patch}).success).toBe(false);
 });
});
