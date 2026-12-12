import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';
import { buildCheckoutPayload } from '../services/checkoutIntent';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import { posApi } from '../api/pos';
import client from '../api/client';

const id = '11111111-1111-4111-8111-111111111111';
const revisionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const selected = {revisionId, revision:1, label:'盒'};
const product = {id, sku:'A', name:'合成商品', retailPrice:'1.25', stockQuantity:20};
const scope = 'tenant:actor';
beforeEach(() => {
  localStorage.clear(); vi.stubGlobal('crypto',webcrypto);
  useCheckoutRecoveryStore.getState().hydrate(scope);
  useCartStore.setState({items:[],currentSalesStaffId:null,orderDiscountAmount:0,orderDiscountNote:'',paymentMethod:'CASH'});
});
afterEach(() => {vi.unstubAllGlobals(); vi.restoreAllMocks();});
const payload = () => ({ commandId: crypto.randomUUID(), ...buildCheckoutPayload({
  ...useCartStore.getState(), customerId:undefined, shiftId:'shift-1', salesStaffId:null,
}) });

it('sends loose and selected pack revisions separately, with an exact v2 fingerprint', async () => {
  const cart = useCartStore.getState();
  cart.addPackage(product,3,selected); cart.addPackage(product,3,selected); cart.addItem(product);
  const mixed = payload();
  expect(mixed.payloadVersion).toBe(2);
  expect(mixed.cartItems).toEqual([
    {productId:id,quantity:6,discountRate:0,packageRevisionId:revisionId,packageCount:2},
    {productId:id,quantity:1,discountRate:0},
  ]);
  expect(await checkoutPayloadHash(mixed)).toBe('028c84ec509add52045dac02a2cdfc7e1318b2bcfebdb3e967c745c7d9ab05a7');
  const post = vi.spyOn(client,'post').mockImplementation(async (_path, body) => {
    const { cartItems } = body as ReturnType<typeof payload>;
    return { status:201, data:{ success:true, data:{
      id, orderNumber:'SYN', paymentMethod:'CASH', totalAmount:'8.75',
      items:cartItems.map(({productId,quantity}) => ({productId,quantity,unitPrice:'1.25',finalUnitPrice:'1.25'})),
    } } };
  });
  const get = vi.spyOn(client,'get').mockResolvedValue({
    status:200, data:{success:true,data:{commandId:mixed.commandId,status:'UNKNOWN'}},
  });
  await posApi.checkout(mixed); await posApi.getPackageCheckoutCommand(mixed.commandId);
  expect(post).toHaveBeenCalledWith('/pos/package-checkouts',mixed);
  expect(get).toHaveBeenCalledWith('/pos/package-checkouts/'+mixed.commandId);
  cart.updateQuantity(id,9); expect(payload().cartItems[1].quantity).toBe(3);
  cart.updateQuantity(id,4); expect(useCartStore.getState().items[0].quantity).toBe(9);
  cart.removePackage(id,revisionId); expect(payload().cartItems[0].packageCount).toBe(1);
  cart.removePackage(id,revisionId);
  const loose = payload();
  expect(loose.payloadVersion).toBeUndefined(); expect(loose.cartItems).toEqual([{productId:id,quantity:3,discountRate:0}]);
  await posApi.checkout(loose); expect(post).toHaveBeenCalledWith('/pos/checkout',loose);
});

it('keeps distinct selected revisions when holding the cart and rejects altered frozen package counts', () => {
  const cart = useCartStore.getState();
  cart.addPackage(product,3,selected);
  cart.addPackage(product,4,{revisionId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',revision:2,label:'袋'});
  cart.holdCurrentCart(); cart.recallHeldCart(useCartStore.getState().heldCarts[0].id);
  const frozen = useCheckoutRecoveryStore.getState().prepare(payload(),useCartStore.getState());
  expect(frozen.payload.cartItems.map(line=>line.quantity)).toEqual([3,4]);
  frozen.payload.cartItems[0].packageCount = 2;
  localStorage.setItem('pos-checkout-intent-v1:'+scope, JSON.stringify(frozen));
  expect(() => useCheckoutRecoveryStore.getState().hydrate(scope)).toThrow();
});
