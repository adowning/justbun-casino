import { defineContract } from '@cashflow/sdk';

const stringSchema = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate: (value: unknown) =>
      typeof value === 'string'
        ? { value }
        : { issues: [{ message: 'expected string' }] },
  },
} as const;

const textSchema = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate: (value: unknown) =>
      typeof value === 'object' && value !== null && 'text' in value &&
      typeof (value as { text: unknown }).text === 'string'
        ? { value: value as { text: string } }
        : { issues: [{ message: 'expected { text: string }' }] },
  },
} as const;

/** One Contract driving HTTP, SSE, and WebSocket in the Vapor example. */
export const sdkContract = defineContract({
  http: {
    greeting: defineContract.http({
      method: 'GET',
      path: '/api/greeting',
      response: stringSchema,
    }),
  },
  events: {
    notice: defineContract.event({ data: stringSchema }),
    'chat.echo': defineContract.event({ data: textSchema }),
  },
});
