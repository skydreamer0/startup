import {test} from 'node:test';
import assert from 'node:assert/strict';
import {locationArgs} from './local-release.mjs';
const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const loc={tenantId:id,storeId:id,locationId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',code:'A',name:'安全庫位'};
test('location input is fixed-field, single-store and passed as literal psql variables',()=>{
 assert.deepEqual(locationArgs(loc),['tenant_id='+id,'store_id='+id,'location_id='+loc.locationId,'location_code=A','location_name=安全庫位']);
 for(const x of [{...loc,storeId:loc.locationId},{...loc,code:'\n'}, {...loc,locationId:'not-id'}, {...loc,extra:'x'}]) assert.throws(()=>locationArgs(x));
});
