// Browser/SDK-safe root. It exports types only. Runtime table and DTO schemas
// live in `@justbun/shared/server` for server code. The drizzle-kit barrel at
// `src/db/schema/index.ts` is never an application import target.
export type { User, NewUser } from './db/schema/users/users';
export type { PublicUser } from './gen/dto';
