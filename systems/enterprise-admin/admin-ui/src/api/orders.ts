import { readCatalog, requireV1Reply } from '../../../packages/contracts/src/v1/catalog';
import { confirmed, once } from './confirmed';
import { listOrdersV1, readOrderV1, createPendingOrderV1, setOrderStatusV1 } from './contract-client.generated';
import {
    createOrderBody, orderCreatedResponse, orderDetailResponse, orderStatusResponse,
    orderFilter, updateOrderBody, readSameOrder, readOrderList, visibleOrder,
    verifyPendingOrder, verifyOrderJoins,
} from '../../../packages/contracts/src/v1/orders';

export type { OrderListRow as Order } from '../../../packages/contracts/src/v1/orders';

// Legacy general orders have no checkout command key. Do not let a session
// refresh silently submit another order or status change.
export const ordersApi = {
    getOrders: async (filters: { customerId?: string; status?: string } = {}, permissions: readonly string[] = [], signal?: AbortSignal) => {
        const params = orderFilter.parse(filters);
        const { data } = confirmed(await listOrdersV1({ params, ...(signal ? { signal } : {}) }));
        requireV1Reply(data);
        return readOrderList(data, params, permissions);
    },
    getOrderById: async (id: string, permissions: readonly string[] = [], signal?: AbortSignal) => {
        const { data } = confirmed(await readOrderV1({ id }, signal ? { signal } : undefined));
        const result = readSameOrder(readCatalog(orderDetailResponse, data), id);
        verifyOrderJoins((data as { data: unknown }).data);
        return { ...result, data: visibleOrder(result.data, permissions) };
    },
    createOrder: async (data: Record<string, unknown>, permissions: readonly string[] = []) => {
        const body = createOrderBody.parse(data);
        const response = confirmed(await createPendingOrderV1(body, once), 201);
        const result = readCatalog(orderCreatedResponse, response.data);
        const saved = verifyPendingOrder(result.data, body);
        return { ...result, data: visibleOrder(saved, permissions) };
    },
    updateStatus: async (id: string, status: string, permissions: readonly string[] = []) => {
        const body = updateOrderBody.parse({ status });
        const { data } = confirmed(await setOrderStatusV1({ id }, body, once));
        const result = readSameOrder(readCatalog(orderStatusResponse, data), id);
        verifyOrderJoins((data as { data: unknown }).data);
        if (result.data.status !== status || result.data.paymentStatus !== 'unpaid'
            || result.data.orderNumber !== null || result.data.shiftId != null || result.data.financePolicyVersion != null) {
            throw new Error('請核對原訂單狀態');
        }
        return { ...result, data: visibleOrder(result.data, permissions) };
    },
};
