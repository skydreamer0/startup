import {
    addInteractionBody, customerDetailResult, customerPageQuery, customerParams, expectCustomer,
    interactionResult, readCustomers, readCustomerWire,
} from '../../../packages/contracts/src/v1/customer';
import { addCustomerInteractionV1, listCustomersV1, readCustomerV1 } from './contract-client.generated';
import { once } from './confirmed';

export type { Customer, Interaction, CustomerListResponse } from '../../../packages/contracts/src/v1/customer';

export const crmApi = {
    getCustomers: async (params?: { type?: string; hasLine?: string; page?: string }, signal?: AbortSignal) => {
        const query = customerPageQuery.parse(params ?? {});
        return readCustomers(await listCustomersV1({ params: query, ...(signal && { signal }) }), query);
    },

    getCustomerById: async (id: string, signal?: AbortSignal) => {
        customerParams.parse({ id });
        const response = await readCustomerV1({ id }, signal ? { signal } : undefined);
        const row = readCustomerWire(customerDetailResult, response).data;
        expectCustomer(row.id === id);
        return row;
    },

    addInteraction: async (customerId: string, payload: { type: string; content?: string }) => {
        customerParams.parse({ id: customerId });
        const body = addInteractionBody.parse(payload);
        // A v1 interaction has no idempotency key. Do not replay it on token refresh.
        const response = await addCustomerInteractionV1({ id: customerId }, body, once);
        const row = readCustomerWire(interactionResult, response, 201).data;
        expectCustomer(row.customerId === customerId && row.type === body.type && row.content === (body.content ?? null));
        return row;
    },
};
