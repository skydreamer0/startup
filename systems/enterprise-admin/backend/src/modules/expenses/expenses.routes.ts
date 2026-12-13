import {
  expenseBody, expenseQuery, expenseUpdateBody, noRegisterBody, noRegisterQuery, registerId,
} from '../../kernel/v1/register.generated';
import { validate } from '../../middleware/validate.middleware';
import { Router } from 'express';
import { ExpensesController } from './expenses.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';

const router = Router();

// Protect all expense routes
router.use(authMiddleware);

// Routes
router.get('/', requirePermission('read:reports'), validate({ query: expenseQuery }), ExpensesController.getExpenses);
router.post('/', requirePermission('manage:reports'), validate({ query: noRegisterQuery, body: expenseBody }), ExpensesController.createExpense);
router.put('/:id', requirePermission('manage:reports'), validate({ params: registerId, query: noRegisterQuery, body: expenseUpdateBody }), ExpensesController.updateExpense);
router.delete('/:id', requirePermission('manage:reports'), validate({ params: registerId, query: noRegisterQuery, body: noRegisterBody }), ExpensesController.deleteExpense);

export default router;
