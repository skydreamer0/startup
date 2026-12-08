import { scaledInteger,decimalFromInteger } from '../../../packages/contracts/src/common/exact-decimal';
import type {CartItem} from '../store/cartStore';
// Same decimal(12,4) / percentage(6) precision as the posting engine. Do not round an
// unrepresentable price to make a sale pass. Only canonical numbers reach the existing v1/v2 wire.
const max = 999999999999n;
function amount(raw:number|string){let text=String(raw);
  if(!/^\d+(?:\.\d+)?$/.test(text)||text.length>64)throw Error('Invalid amount');
  if(text.includes('.'))text=text.replace(/0+$/,'').replace(/\.$/,'');
  const units=scaledInteger(text,4);
  if(units<0n||units>max)throw Error('Out of range');return units;}
export function splitCartUnits(items:readonly CartItem[],discount:number){
  try{
    let subtotal=0n;
    for(const {product,discountRate,quantity} of items){
      const rate=scaledInteger(String(discountRate),6);
      if(rate<0n||rate>100000000n||!Number.isSafeInteger(quantity)||quantity<1)return null;
      const priced=amount(product.retailPrice)*(100000000n-rate);
      if(priced%100000000n!==0n)return null;
      subtotal+=priced/100000000n*BigInt(quantity);
    }
    const total=subtotal-amount(discount);
    return total<0n||total>max?null:{subtotal,total};
  }catch{return null;}
}
export function tenderUnits(values:readonly (number|string)[]){
  try{return values.reduce((sum,value)=>sum+amount(value),0n);}catch{return null;}
}
export function humanAmount(units:bigint){return decimalFromInteger(units,4);}
