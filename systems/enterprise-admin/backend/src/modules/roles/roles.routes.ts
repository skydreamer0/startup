import { Router } from 'express';
import { RolesController } from './roles.controller';
import { auditRoleReplacementDenied } from './roles.service';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { noQuery, validate } from '../../middleware/validate.middleware';
import { createRoleSchema, updateRolePermissionsRequest, roleIdParamSchema } from './roles.schema';

const router = Router();
const controller = new RolesController();

// All role routes require authentication
router.use(authMiddleware);

router.get('/', requirePermission('read:roles'), validate({ query: noQuery }), controller.list.bind(controller));

router.post(
    '/',
    requirePermission('create:roles'),
    validate({ body: createRoleSchema }),
    controller.create.bind(controller),
);

router.put(
    '/:id/permissions',
    requirePermission('update:roles', auditRoleReplacementDenied),
    validate({ params: roleIdParamSchema, body: updateRolePermissionsRequest }),
    controller.updatePermissions.bind(controller),
);

// Permission listing
router.get(
    '/permissions',
    requirePermission('read:roles'),
    validate({ query: noQuery }),
    controller.listPermissions.bind(controller),
);

export default router;
