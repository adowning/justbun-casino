import type { DrzlConfigInput } from '@drzl/cli/config';

export default {
  schema: 'packages/shared/src/db/schema/index.ts',
  include: ['users'],
  columns: {
    users: { omit: ['passwordHash'] },
  },
  generators: [
    { kind: 'arktype', path: 'packages/shared/src/gen/arktype' },
    { kind: 'hono', path: 'packages/api/src/gen/hono', validation: { useShared: true, library: 'arktype', importPath: '../../../../shared/src/gen/arktype/index.ts' } },
    { kind: 'service', path: 'packages/api/src/gen/services', validation: { library: 'arktype' } },
  ],
} satisfies DrzlConfigInput;
