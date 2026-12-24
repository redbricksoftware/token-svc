/** For `@ValidateIf`: may be left out, but not `null`, which `@IsOptional` would let through. */
export const given = (_: unknown, value: unknown): boolean => value !== undefined;
