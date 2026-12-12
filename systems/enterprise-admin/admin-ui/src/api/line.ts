import {
    broadcastBody, broadcastResult, broadcastsResult, expectCustomer, readCustomerWire,
    type BroadcastsPage, type LineSegment, type MessageBroadcast,
} from '../../../packages/contracts/src/v1/customer';
import { createLineBroadcastV1, listLineBroadcastsV1 } from './contract-client.generated';

export type { BroadcastsPage, LineSegment, MessageBroadcast };

export const lineApi = {
    listBroadcasts: async (): Promise<BroadcastsPage> => {
        const result = readCustomerWire(broadcastsResult, await listLineBroadcastsV1()).data;
        expectCustomer(result.page === 1 && result.limit === 20);
        return result;
    },

    broadcast: async (payload: {
        segment: LineSegment;
        title: string;
        content: string;
    }): Promise<MessageBroadcast> => {
        const body = broadcastBody.parse(payload);
        const response = await createLineBroadcastV1(body, { _retry: true, timeout: 15000 });
        const row = readCustomerWire(broadcastResult, response, 201).data;
        expectCustomer(row.targetSegment === body.segment && row.title === body.title && row.content === body.content);
        return row;
    },
};
