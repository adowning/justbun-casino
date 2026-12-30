// Generated from DRZL row schemas by packages/shared/scripts/generate-dto.ts. Do not edit.

import { SelectusersSchema } from '../arktype/users.arktype';

export const PublicUserSchema = SelectusersSchema
  .merge({
    bannedAt: 'string | null',
    bannedUntil: 'string | null',
    lastSeenAt: 'string | null',
    createdAt: 'string',
    updatedAt: 'string',
  })
  .onUndeclaredKey('reject');

export type PublicUser = typeof PublicUserSchema.infer;
