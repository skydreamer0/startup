// Keep the existing router and service imports on the shared v1 definition.
export {
    createRoleSchema, updateRolePermissionsSchema, roleIdParamSchema,
    type CreateRoleInput, type UpdateRolePermissionsInput,
} from '../../kernel/v1/identity.generated';
