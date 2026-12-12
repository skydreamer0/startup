// Keep the existing router and service imports on the shared v1 definition.
export {
    createUserSchema, updateUserSchema, listUsersQuerySchema, userIdParamSchema,
    type CreateUserInput, type UpdateUserInput, type ListUsersQuery,
} from '../../kernel/v1/identity.generated';
