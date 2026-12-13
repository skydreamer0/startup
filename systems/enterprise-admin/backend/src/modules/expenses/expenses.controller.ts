import {
  projectRegister,
  expenseListResult, expenseResult,
  deletedExpenseResult,
} from '../../kernel/v1/register.generated';
import { Request, Response, NextFunction } from 'express';
import { ExpensesService } from './expenses.service';

type ExpenseListQuery = {
    period?: string;
    type?: string;
    page?: string;
    limit?: string;
};

export class ExpensesController {
    static async getExpenses(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await ExpensesService.getExpenses(req.query as ExpenseListQuery);
            res.json(projectRegister(expenseListResult, result));
        } catch (error) {
            next(error);
        }
    }

    static async createExpense(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await ExpensesService.createExpense(req.body);
            res.status(201).json(projectRegister(expenseResult, result));
        } catch (error) {
            next(error);
        }
    }

    static async updateExpense(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await ExpensesService.updateExpense(req.params.id as string, req.body);
            res.json(projectRegister(expenseResult, result));
        } catch (error) {
            next(error);
        }
    }

    static async deleteExpense(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await ExpensesService.deleteExpense(req.params.id as string);
            res.json(projectRegister(deletedExpenseResult, result));
        } catch (error) {
            next(error);
        }
    }
}
