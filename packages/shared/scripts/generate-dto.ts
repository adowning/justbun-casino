/**
 * Generates public wire DTOs and the wire contract from DRZL row schemas.
 * `drzl.config.ts` configures column exclusion, including passwordHash.
 * This script reads every date column and its nullability from Drizzle table
 * metadata, so adding a timestamp column needs no code edits.
 * Run it with `bun run drzl:generate`. `bun run drzl:check` verifies the output.
 */
import { getTableColumns } from 'drizzle-orm';
import { users } from '../src/db/schema/users/users';

const tables = { users };

const dtoPolicy = {
  user: {
    table: 'users',
    selectSchema: 'SelectusersSchema',
  },
} as const;

const eventPolicy = {
  'user:updated': { dto: 'user' },
} as const;

const httpPolicy = {
  getUser: {
    method: 'GET',
    path: '/api/users/:id',
    responseDto: 'user',
  },
} as const;

const header = '// Generated from DRZL row schemas by packages/shared/scripts/generate-dto.ts. Do not edit.\n';

const publicNames = (dto: string) => {
  if (!(dto in dtoPolicy)) throw new Error(`Unknown DTO "${dto}" in dtoPolicy`);
  const name = dto[0].toUpperCase() + dto.slice(1);
  return { schema: `Public${name}Schema`, type: `Public${name}` } as const;
};

const files = new Map<string, string>();

for (const [name, policy] of Object.entries(dtoPolicy)) {
  const overrides = Object.entries(getTableColumns(tables[policy.table]))
    .filter(([, column]) => column.dataType === 'date')
    .map(([field, column]) => `    ${field}: '${column.notNull ? 'string' : 'string | null'}',`)
    .join('\n');
  files.set(
    `packages/shared/src/gen/dto/${name}.ts`,
    `${header}
import { ${policy.selectSchema} } from '../arktype/${policy.table}.arktype';

export const ${publicNames(name).schema} = ${policy.selectSchema}
  .merge({
${overrides}
  })
  .onUndeclaredKey('reject');

export type ${publicNames(name).type} = typeof ${publicNames(name).schema}.infer;
`,
  );
}

files.set(
  'packages/shared/src/gen/dto/index.ts',
  `${header}\n${Object.keys(dtoPolicy)
    .map((entity) => `export * from './${entity}';`)
    .join('\n')}\n`,
);

const dtoImports = [
  ...new Set([
    ...Object.values(eventPolicy).map(({ dto }) => dto),
    ...Object.values(httpPolicy).map(({ responseDto }) => responseDto),
  ]),
]
  .sort()
  .map((dto) => {
    const schemas = [
      ...new Set([
        ...Object.entries(eventPolicy)
          .filter(([, policy]) => policy.dto === dto)
          .map(([, policy]) => publicNames(policy.dto).schema),
        ...Object.entries(httpPolicy)
          .filter(([, policy]) => policy.responseDto === dto)
          .map(([, policy]) => publicNames(policy.responseDto).schema),
      ]),
    ];
    return `import { type ${publicNames(dto).type}, ${schemas.join(', ')} } from './dto/${dto}';`;
  })
  .join('\n');

const httpEntries = Object.entries(httpPolicy)
  .map(
    ([name, policy]) =>
      `    ${name}: {\n` +
      `      method: '${policy.method}',\n` +
      `      path: '${policy.path}',\n` +
      `      response: ${publicNames(policy.responseDto).schema},\n` +
      `    },`,
  )
  .join('\n');

const eventConfigEntries = Object.entries(eventPolicy)
  .map(([event, { dto }]) => `  '${event}': { data: ${publicNames(dto).schema} },`)
  .join('\n');

const eventMapTypes = Object.entries(eventPolicy)
  .map(
    ([event, { dto }]) =>
      `  '${event}': {\n` +
      `    type: '${event}';\n` +
      `    schema: typeof ${publicNames(dto).schema};\n` +
      `    responseSchema: undefined;\n` +
      `    data: ${publicNames(dto).type};\n` +
      `  };`,
  )
  .join('\n');

const eventMapValues = Object.entries(eventPolicy)
  .map(
    ([event, { dto }]) =>
      `    '${event}': {\n` +
      `      ...events['${event}'],\n` +
      `      type: '${event}',\n` +
      `      schema: ${publicNames(dto).schema},\n` +
      `      responseSchema: undefined,\n` +
      `    } as unknown as WireEventMap['${event}'],`,
  )
  .join('\n');

files.set(
  'packages/shared/src/gen/events.ts',
  `${header}
${dtoImports}

export const events = {
${eventConfigEntries}
} as const;

export type WireEventMap = {
${eventMapTypes}
};

export const contract = {
  http: {
${httpEntries}
  },
  events,
  toEventMap: (): WireEventMap => ({
${eventMapValues}
  }),
} as const;
`,
);

files.set(
  'packages/shared/src/gen/wire.ts',
  `${header}
export * from './dto';
export * from './events';
`,
);

const check = process.argv.includes('--check');
let stale = 0;
for (const [path, content] of files) {
  const existing = await Bun.file(path).exists() ? await Bun.file(path).text() : null;
  if (existing === content) continue;
  stale++;
  if (check) {
    console.error(`stale generated DTO: ${path}`);
  } else {
    await Bun.write(path, content);
    console.log(`generated ${path}`);
  }
}

if (check && stale > 0) {
  console.error(`${stale} generated DTO file(s) out of date; run bun run drzl:generate`);
  process.exit(1);
}
