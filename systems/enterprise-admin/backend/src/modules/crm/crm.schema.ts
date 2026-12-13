import { addInteractionBody, createCustomerBody, updateCustomerBody } from '../../kernel/v1/customer.generated';

// V1 accepts a calendar date or an ISO instant. Preserve the original UTC
// conversion and the old empty field semantics after wire validation.
function profile<T extends { birthday?: string }>(input: T) {
    return { ...input, birthday: input.birthday ? new Date(input.birthday).toISOString() : undefined };
}
export const createCustomerSchema = createCustomerBody.transform(profile);
export const updateCustomerSchema = updateCustomerBody.transform(profile);
export const createInteractionSchema = addInteractionBody;
