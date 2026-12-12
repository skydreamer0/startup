import {
    createExpenseV1, deleteExpenseV1, listExpensesV1, updateExpenseV1,
} from './contract-client.generated';
import {
    deletedExpenseResult, expenseBody, expenseListResult, expenseQuery, expenseResult, expenseUpdateBody,
    expectRegister, readRegister, registerId,
} from '../../../packages/contracts/src/v1/register';

export type Expense = ReturnType<typeof expenseResult.parse>['data'];
type ExpenseInput = ReturnType<typeof expenseBody.parse>;

const once = { timeout: 15000, _retry: true };

function matches(row: Expense, body: Partial<ExpenseInput>) {
    return (body.type === undefined || row.type === body.type)
        && (body.period === undefined || row.period === body.period)
        && (body.description === undefined || row.description === body.description)
        && (body.amount === undefined || Number(row.amount) === body.amount);
}

export const expensesApi = {
    getExpenses: async (query?: { period?: string; type?: string; page?: string; limit?: string }) => {
        const filters = expenseQuery.parse(query ?? {});
        const response = await listExpensesV1({ params: filters });
        const { data } = readRegister(expenseListResult, response);
        expectRegister(data.page === Number(filters.page ?? 1) && data.limit === Number(filters.limit ?? 50)
            && data.data.length <= data.limit && data.data.every(row => matches(row, filters)));
        return data;
    },
    createExpense: async (input: ExpenseInput): Promise<Expense> => {
        const body = expenseBody.parse(input);
        const { data } = readRegister(expenseResult, await createExpenseV1(body, once), 201);
        expectRegister(matches(data, body));
        return data;
    },
    updateExpense: async (id: string, input: Partial<ExpenseInput>): Promise<Expense> => {
        const body = expenseUpdateBody.parse(input);
        const { data } = readRegister(expenseResult, await updateExpenseV1(registerId.parse({ id }), body, once));
        expectRegister(data.id === id && matches(data, body));
        return data;
    },
    deleteExpense: async (id: string): Promise<void> => {
        readRegister(deletedExpenseResult, await deleteExpenseV1(registerId.parse({ id }), once));
    },
};
