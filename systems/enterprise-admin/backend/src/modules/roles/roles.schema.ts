// Keep the existing router and service imports on the shared v1 definition.
export {
    createRoleSchema, updateRolePermissionsSchema, updateRolePermissionsRequest, roleIdParamSchema,
    type CreateRoleInput, type UpdateRolePermissionsInput,
} from '../../kernel/v1/identity.generated';
