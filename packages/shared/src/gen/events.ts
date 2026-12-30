// Generated from DRZL row schemas by packages/shared/scripts/generate-dto.ts. Do not edit.

import { type PublicUser, PublicUserSchema } from './dto/user';

export const events = {
  'user:updated': { data: PublicUserSchema },
} as const;

export type WireEventMap = {
  'user:updated': {
    type: 'user:updated';
    schema: typeof PublicUserSchema;
    responseSchema: undefined;
    data: PublicUser;
  };
};

export const contract = {
  http: {
    getUser: {
      method: 'GET',
      path: '/api/users/:id',
      response: PublicUserSchema,
    },
  },
  events,
  toEventMap: (): WireEventMap => ({
    'user:updated': {
      ...events['user:updated'],
      type: 'user:updated',
      schema: PublicUserSchema,
      responseSchema: undefined,
    } as unknown as WireEventMap['user:updated'],
  }),
} as const;
