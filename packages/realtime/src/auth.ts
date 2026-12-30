// src/auth.ts
//
// Mandatory authentication core shared by the SSE emitter and the WebSocket
// server adapter. The library never stores users or sessions: apps supply a
// `verify` function (or a ticket store) and the library extracts credentials,
// runs verification, and mints an unforgeable `Authorized` context that gates
// every stream/connection.
//
// Transports:
// - SSE: `Authorization: Bearer <token>` or a session cookie (headers only;
//   query-string credentials are never accepted).
// - WebSocket: a short-lived, single-use, audience-bound ticket presented as
//   a URL query parameter or as a cookie (browsers cannot set headers on a
//   WebSocket handshake), following the ticket pattern from Heroku's
//   "WebSocket Security" guide:
//   https://devcenter.heroku.com/articles/websocket-security
import { CashflowError } from './types/core';

/** Anything that can carry HTTP headers: Fetch `Headers`/`Request`, Bun's
 * request, Node's `IncomingMessage.headers`, or a plain record. */
export type HeaderInput =
  | Headers
  | Request
  | Record<string, string | string[] | undefined>;

/** A credential extracted from a request, whatever transport delivered it. */
export type Credential =
  | { kind: 'bearer'; token: string }
  | { kind: 'cookie'; token: string }
  | { kind: 'ticket-query'; token: string; param: string }
  | { kind: 'ticket-cookie'; token: string };

export type TicketCredential = Extract<
  Credential,
  { kind: 'ticket-query' | 'ticket-cookie' }
>;

/** Context handed to `verify`. For WebSocket, `query` holds every URL query
 * parameter (first value wins) so apps can check their own variable params.
 * `origin` is advisory only. Never treat it as authentication. */
export interface AuthContext {
  transport: 'sse' | 'websocket';
  request?: Request;
  query?: Record<string, string>;
  ip?: string;
  origin?: string;
  audience?: string;
}

/** Context handed to `canAccessEvent`. */
export interface AccessContext {
  transport: 'sse' | 'websocket';
  direction: 'in' | 'out';
  clientId?: string;
  connectionRef?: unknown;
}

/** Per-event ACL hook. Must return `true` for the event to flow; returning a
 * falsy value or throwing denies it (fail closed). */
export type CanAccessEvent<P = unknown> = (
  principal: P,
  eventName: string,
  ctx: AccessContext
) => boolean;

/** Context handed to `revalidate`. */
export interface RevalidateContext {
  transport: 'sse' | 'websocket';
  clientId?: string;
  connectionRef?: unknown;
  authorizedAt: number;
}

/** Mid-connection expiry hook: called when a connection reaches
 * `maxConnectionAgeMs`. Return `true` to keep it open for another interval;
 * `false` or a throw disconnects it. */
export type Revalidate<P = unknown> = (
  principal: P,
  ctx: RevalidateContext
) => boolean | Promise<boolean>;

/**
 * A verified authentication context. Only `authorize*()` can mint one. A
 * hand-built object with the same shape is rejected. It is tracked in a
 * module-private WeakSet. Pass the object through exactly as returned.
 */
export interface Authorized<P = unknown> {
  readonly ok: true;
  readonly principal: P;
  /** Epoch ms at which this context was minted; drives mid-connection expiry. */
  readonly authorizedAt: number;
}

/**
 * Why an authorization attempt failed. Server-side only (logging/metrics via
 * `onAuthFailure` and `Unauthorized.reason`). The wire response is always
 * the same generic 401. `'invalid'` is the catch-all for a credential the
 * app verifier rejected.
 */
export type AuthFailureReason =
  | 'missing' // no credential presented at all
  | 'malformed' // credential present but unusable (e.g. bad Bearer syntax)
  | 'invalid' // verifier rejected the credential
  | 'expired' // ticket past its TTL
  | 'reused' // ticket already consumed (or never issued, which is indistinguishable)
  | 'audience_mismatch' // ticket minted for a different audience
  | 'ip_mismatch' // ticket bound to a different client IP
  | 'claims_rejected' // ticket consumed OK but app verifyClaims said no
  | 'verifier_error'; // verify threw (details logged server-side)

export interface AuthFailureInfo<P = unknown> {
  reason: AuthFailureReason;
  transport: 'sse' | 'websocket';
  /** Credential kind presented, if any. The token itself is never included. */
  kind?: Credential['kind'];
  /** Principal, when the failure happened after a successful verification. */
  principal?: P;
  /** Underlying error, when `reason` is `'verifier_error'`. */
  error?: unknown;
}

export interface AuthSuccessInfo<P = unknown> {
  transport: 'sse' | 'websocket';
  kind: Credential['kind'];
  principal: P;
  audience?: string;
}

/**
 * Audit hooks. `onAuthFailure` fires for every rejection (including missing
 * credentials); `onAuthSuccess` after every verification. Neither ever
 * receives the credential token. Hooks are invoked synchronously after the
 * outcome is decided; a throwing hook is logged and ignored.
 */
export interface AuthHooks<P = unknown> {
  onAuthFailure?: (info: AuthFailureInfo<P>) => void;
  onAuthSuccess?: (info: AuthSuccessInfo<P>) => void;
}

export type AuthFailureHook<P = unknown> = (
  info: AuthFailureInfo<P>
) => void;
export type AuthSuccessHook<P = unknown> = (
  info: AuthSuccessInfo<P>
) => void;

/**
 * A rejected authentication. `response` is a ready-made generic 401; the
 * body never reveals why verification failed. `reason` is server-side only
 * (for logging/metrics) and is never sent on the wire.
 */
export interface Unauthorized {
  readonly ok: false;
  readonly status: 401;
  readonly wwwAuthenticate: 'Bearer';
  readonly cacheControl: 'no-store';
  /** Server-side failure reason; never serialized into the response. */
  readonly reason: AuthFailureReason;
  readonly response: Response;
}

const issuedAuthorized = new WeakSet<object>();

/** Runtime brand check: true only for objects minted by `authorize*()`. */
export function isAuthorized<P = unknown>(
  value: unknown
): value is Authorized<P> {
  return (
    typeof value === 'object' &&
    value !== null &&
    issuedAuthorized.has(value)
  );
}

function unauthorized(reason: AuthFailureReason): Unauthorized {
  return {
    ok: false,
    status: 401,
    wwwAuthenticate: 'Bearer',
    cacheControl: 'no-store',
    reason,
    get response(): Response {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer'
        }
      });
    }
  };
}

/**
 * Internal channel: a `verify` wrapper (ticket auth) can record the precise
 * failure reason for the current attempt on the context object by identity.
 * `verifyWith` reads it when the verifier rejects, so ticket failures
 * surface as `expired`/`reused`/… instead of a generic `'invalid'`.
 * Symbol-keyed + non-enumerable: invisible to user verify/hook code.
 */
const ticketFailureReasonKey = Symbol('realtime.ticketFailureReason');

function setTicketFailureReason(
  ctx: AuthContext,
  reason: AuthFailureReason
): void {
  Object.defineProperty(ctx, ticketFailureReasonKey, {
    value: reason,
    enumerable: false,
    configurable: true,
    writable: true
  });
}

function takeTicketFailureReason(
  ctx: AuthContext
): AuthFailureReason | undefined {
  const reason = (ctx as unknown as Record<symbol, unknown>)[
    ticketFailureReasonKey
  ] as AuthFailureReason | undefined;
  return reason;
}

function notifyFailure<P>(
  hooks: AuthHooks<P> | undefined,
  info: AuthFailureInfo<P>
): void {
  if (!hooks?.onAuthFailure) return;
  try {
    hooks.onAuthFailure(info);
  } catch (error) {
    console.error('realtime: onAuthFailure threw:', error);
  }
}

function notifySuccess<P>(
  hooks: AuthHooks<P> | undefined,
  info: AuthSuccessInfo<P>
): void {
  if (!hooks?.onAuthSuccess) return;
  try {
    hooks.onAuthSuccess(info);
  } catch (error) {
    console.error('realtime: onAuthSuccess threw:', error);
  }
}

async function verifyWith<P>(
  cred: Credential,
  verify: (cred: Credential, ctx: AuthContext) => Promise<P | null> | P | null,
  ctx: AuthContext,
  hooks?: AuthHooks<P>
): Promise<Authorized<P> | Unauthorized> {
  let principal: P | null | undefined;
  try {
    principal = await verify(cred, ctx);
  } catch (error) {
    // Never leak the failure (or the token) to the client.
    console.error('realtime: auth verifier threw:', error);
    notifyFailure(hooks, {
      reason: 'verifier_error',
      transport: ctx.transport,
      kind: cred.kind,
      error
    });
    return unauthorized('verifier_error');
  }
  // Principals must be truthy values; null/undefined/false/0/'' all reject.
  if (!principal) {
    const reason = takeTicketFailureReason(ctx) ?? 'invalid';
    notifyFailure(hooks, {
      reason,
      transport: ctx.transport,
      kind: cred.kind
    });
    return unauthorized(reason);
  }
  const authorized: Authorized<P> = {
    ok: true,
    principal,
    authorizedAt: Date.now()
  };
  issuedAuthorized.add(authorized);
  notifySuccess(hooks, {
    transport: ctx.transport,
    kind: cred.kind,
    principal,
    audience: ctx.audience
  });
  return authorized;
}

/** Reads one header from a `Headers`/`Request`/plain-record input.
 * Record keys match case-insensitively; array values join like Node does. */
export function readHeader(
  input: unknown,
  name: string
): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const wanted = name.toLowerCase();
  if (typeof record.get === 'function') {
    const value = (record.get as (n: string) => unknown)(wanted);
    return value == null ? undefined : String(value);
  }
  if (
    record.headers &&
    typeof record.headers === 'object' &&
    record.headers !== record
  ) {
    const value = readHeader(record.headers, wanted);
    if (value !== undefined) return value;
  }
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === wanted) {
      const value = record[key];
      if (Array.isArray(value)) {
        return value.join(wanted === 'cookie' ? '; ' : ', ');
      }
      return value == null ? undefined : String(value);
    }
  }
  return undefined;
}

/** Parses a `Cookie` header for one name. First occurrence wins; values are
 * `decodeURIComponent`-decoded, quoted values unquoted, undecodable or empty
 * values treated as absent. */
export function parseCookieHeader(
  header: string,
  name: string
): string | undefined {
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let raw = part.slice(eq + 1).trim();
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      raw = raw.slice(1, -1);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      continue;
    }
    if (decoded.trim() === '') continue;
    return decoded;
  }
  return undefined;
}

/**
 * Extracts an SSE credential: `Authorization: Bearer …` first, then the
 * session cookie. If an `Authorization` header is present at all, even
 * malformed or with a non-Bearer scheme, it is authoritative. A malformed or
 * rejected bearer never falls back to the cookie.
 */
export function extractCredentials(
  input: HeaderInput,
  opts: { cookieName: string }
): Credential | null {
  return classifySseCredential(input, opts).credential;
}

/**
 * Like `extractCredentials`, but also reports whether a credential was
 * presented at all. A present-but-unusable `Authorization` header is
 * `'malformed'`; nothing usable anywhere is `'missing'`.
 */
export function classifySseCredential(
  input: HeaderInput,
  opts: { cookieName: string }
): { credential: Credential | null; reason: 'malformed' | 'missing' | null } {
  const authorization = readHeader(input, 'authorization');
  if (authorization !== undefined) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    return match
      ? { credential: { kind: 'bearer', token: match[1]! }, reason: null }
      : { credential: null, reason: 'malformed' };
  }
  const cookie = readHeader(input, 'cookie');
  if (cookie !== undefined) {
    const token = parseCookieHeader(cookie, opts.cookieName);
    if (token !== undefined) {
      return { credential: { kind: 'cookie', token }, reason: null };
    }
  }
  return { credential: null, reason: 'missing' };
}

function toUrl(url: string | URL): URL {
  if (url instanceof URL) return url;
  try {
    return new URL(url);
  } catch {
    return new URL(url, 'http://localhost');
  }
}

/** All query parameters of a URL (relative allowed), first value wins. */
export function parseQueryParams(
  url: string | URL
): Record<string, string> {
  const parsed = toUrl(url);
  // Null prototype so keys like `constructor` or `__proto__` are preserved.
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!Object.hasOwn(out, key)) out[key] = value;
  }
  return out;
}

/**
 * Extracts a WebSocket ticket credential. The query parameter wins; the
 * cookie is consulted only when the parameter is absent (a present-but-
 * rejected ticket never falls back). `Authorization` headers are ignored.
 * Browsers cannot send them on a WebSocket handshake anyway.
 */
export function extractTicketCredential(input: {
  url: string | URL;
  headers?: HeaderInput;
  queryParam: string;
  cookieName?: string;
}): TicketCredential | null {
  const value = toUrl(input.url).searchParams.get(input.queryParam);
  if (value !== null && value.trim() !== '') {
    return { kind: 'ticket-query', token: value, param: input.queryParam };
  }
  if (input.cookieName && input.headers) {
    const cookie = readHeader(input.headers, 'cookie');
    if (cookie !== undefined) {
      const token = parseCookieHeader(cookie, input.cookieName);
      if (token !== undefined) return { kind: 'ticket-cookie', token };
    }
  }
  return null;
}

export interface CookieOptions {
  maxAgeSeconds?: number;
  expires?: Date;
  domain?: string;
  /** Default `'/'`. */
  path?: string;
  /** Default `true`. Set `false` only for local development over HTTP. */
  secure?: boolean;
  /** Default `true`. */
  httpOnly?: boolean;
  /** Default `'Lax'`. `'None'` requires `Secure`. */
  sameSite?: 'Strict' | 'Lax' | 'None';
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Serializes a `Set-Cookie` value with secure defaults
 * (`HttpOnly; Secure; SameSite=Lax; Path=/`). Throws on an invalid cookie
 * name, a negative/non-finite `maxAgeSeconds`, CRLF/`;` in `domain`/`path`,
 * or `SameSite=None` without `Secure`. */
export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions = {}
): string {
  if (!COOKIE_NAME_RE.test(name)) {
    throw new CashflowError(
      `serializeCookie: invalid cookie name ${JSON.stringify(name)}`
    );
  }
  const sameSite = opts.sameSite ?? 'Lax';
  if (
    sameSite !== 'Strict' &&
    sameSite !== 'Lax' &&
    sameSite !== 'None'
  ) {
    throw new CashflowError(
      `serializeCookie: invalid sameSite ${JSON.stringify(sameSite)}`
    );
  }
  const secure = opts.secure ?? true;
  if (sameSite === 'None' && !secure) {
    throw new CashflowError(
      'serializeCookie: SameSite=None requires Secure cookies'
    );
  }
  for (const [label, v] of [
    ['domain', opts.domain],
    ['path', opts.path]
  ] as const) {
    if (v !== undefined && /[\r\n;]/.test(v)) {
      throw new CashflowError(
        `serializeCookie: invalid ${label} ${JSON.stringify(v)}`
      );
    }
  }
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.maxAgeSeconds !== undefined) {
    if (!Number.isFinite(opts.maxAgeSeconds) || opts.maxAgeSeconds < 0) {
      throw new CashflowError(
        'serializeCookie: maxAgeSeconds must be a non-negative finite number'
      );
    }
    parts.push(`Max-Age=${Math.floor(opts.maxAgeSeconds)}`);
  }
  if (opts.expires) parts.push(`Expires=${opts.expires.toUTCString()}`);
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  parts.push(`Path=${opts.path ?? '/'}`);
  if (opts.httpOnly ?? true) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  parts.push(`SameSite=${sameSite}`);
  return parts.join('; ');
}

/** A `Set-Cookie` value that immediately expires the named cookie. */
export function clearCookie(
  name: string,
  opts: CookieOptions = {}
): string {
  return serializeCookie(name, '', {
    ...opts,
    maxAgeSeconds: 0,
    expires: new Date(0)
  });
}

/** Options shared by both transports. Authentication is mandatory. There is
 * no opt-out. */
export interface AuthOptions<P = unknown> extends AuthHooks<P> {
  /** Name of the session cookie (required, no default). */
  cookieName: string;
  /** Resolves the principal for a credential, or `null` to reject. The
   * principal must be a truthy value; throwing rejects with a generic 401. */
  verify: (
    cred: Credential,
    ctx: AuthContext
  ) => Promise<P | null> | P | null;
  /** Normalizes principals for targeted send/disconnect matching. Defaults
   * to `Object.is`. Supply this when each auth creates a fresh principal
   * object for the same identity. */
  principalKey?: (principal: P) => unknown;
  /** Per-event ACL. Return `true` to allow; falsy/throw denies. */
  canAccessEvent?: CanAccessEvent<P>;
  /** Disconnect connections older than this (ms), unless `revalidate`
   * keeps them alive. Anchored at authorization time. */
  maxConnectionAgeMs?: number;
  /** Called at expiry; `true` keeps the connection for another interval. */
  revalidate?: Revalidate<P>;
}

/** Options for the WebSocket server adapter. The ticket arrives as a URL
 * query parameter (present-capable in every client) or, when `cookieName`
 * is set, as a cookie. */
export interface WebSocketAuthOptions<P = unknown> extends AuthHooks<P> {
  /** URL query parameter carrying the ticket (required). */
  queryParam: string;
  /** Cookie carrying the ticket, consulted only when the query parameter
   * is absent. */
  cookieName?: string;
  /** Expected ticket audience, exposed to `verify` via the context and
   * enforced by ticket verification. */
  audience?: string;
  /** Resolves the principal for a ticket credential, or `null` to reject. */
  verify: (
    cred: Credential,
    ctx: AuthContext
  ) => Promise<P | null> | P | null;
  principalKey?: (principal: P) => unknown;
  canAccessEvent?: CanAccessEvent<P>;
  maxConnectionAgeMs?: number;
  revalidate?: Revalidate<P>;
  /** Called with the presented credential token when a binding is dropped
   * (ticket-backed auth uses this to revoke). Fire-and-forget; errors log. */
  revokeCredential?: (token: string) => void | Promise<void>;
}

function validateHooks<P>(auth: {
  principalKey?: (principal: P) => unknown;
  canAccessEvent?: CanAccessEvent<P>;
  revalidate?: Revalidate<P>;
  revokeCredential?: (token: string) => void | Promise<void>;
  onAuthFailure?: AuthFailureHook<P>;
  onAuthSuccess?: AuthSuccessHook<P>;
  maxConnectionAgeMs?: number;
}): void {
  if (
    auth.maxConnectionAgeMs !== undefined &&
    (!Number.isFinite(auth.maxConnectionAgeMs) || auth.maxConnectionAgeMs <= 0)
  ) {
    throw new CashflowError(
      'auth.maxConnectionAgeMs must be a positive number when provided'
    );
  }
  for (const key of [
    'principalKey',
    'canAccessEvent',
    'revalidate',
    'revokeCredential',
    'onAuthFailure',
    'onAuthSuccess'
  ] as const) {
    const value = auth[key];
    if (value !== undefined && typeof value !== 'function') {
      throw new CashflowError(`auth.${key} must be a function when provided`);
    }
  }
}

/** Throws `CashflowError` unless `auth` is a usable SSE auth config. */
export function validateSseAuth<P>(auth: AuthOptions<P>): void {
  if (!auth || typeof auth !== 'object') {
    throw new CashflowError(
      'CashflowEmitter requires `auth` ({ cookieName, verify }). Authentication is mandatory'
    );
  }
  if (!auth.cookieName || !String(auth.cookieName).trim()) {
    throw new CashflowError(
      'auth.cookieName is required (name of the session cookie)'
    );
  }
  if (typeof auth.verify !== 'function') {
    throw new CashflowError('auth.verify must be a function');
  }
  validateHooks(auth);
}

/** Throws `CashflowError` unless `auth` is a usable WebSocket auth config. */
export function validateWebSocketAuth<P>(
  auth: WebSocketAuthOptions<P>
): void {
  if (!auth || typeof auth !== 'object') {
    throw new CashflowError(
      'WebSocket server adapter requires `auth` ({ queryParam, verify }). Authentication is mandatory'
    );
  }
  if (!auth.queryParam || !String(auth.queryParam).trim()) {
    throw new CashflowError(
      'auth.queryParam is required (URL parameter carrying the ticket)'
    );
  }
  if (typeof auth.verify !== 'function') {
    throw new CashflowError('auth.verify must be a function');
  }
  validateHooks(auth);
}

/** Principal equality for targeted send/disconnect: `Object.is` on the
 * configured `principalKey` (or on the principals themselves). */
export function principalMatches<P>(
  principalKey: ((principal: P) => unknown) | undefined,
  a: P,
  b: P
): boolean {
  return Object.is(principalKey ? principalKey(a) : a, principalKey ? principalKey(b) : b);
}

export interface ExpiryTimer {
  cancel(): void;
}

/**
 * Schedules mid-connection expiry anchored at `authorizedAt`. When the timer
 * fires, `run` (usually the app's `revalidate`) decides: truthy reschedules
 * for another `maxAgeMs`; anything else calls `onExpire`. Returns `undefined`
 * when `maxAgeMs` is unset. The timer is unref'd where supported so it never
 * keeps a process alive on its own.
 */
export function createExpiryTimer(args: {
  maxAgeMs?: number;
  authorizedAt: number;
  run?: () => boolean | Promise<boolean>;
  onExpire: () => void;
}): ExpiryTimer | undefined {
  const { maxAgeMs, authorizedAt, run, onExpire } = args;
  if (maxAgeMs === undefined) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const schedule = (delay: number): void => {
    if (cancelled) return;
    timer = setTimeout(() => {
      void tick();
    }, Math.max(0, delay));
    (timer as { unref?: () => void } | undefined)?.unref?.();
  };
  const tick = async (): Promise<void> => {
    let ok = false;
    if (run) {
      try {
        ok = await run();
      } catch {
        ok = false;
      }
    }
    if (cancelled) return;
    if (ok) schedule(maxAgeMs);
    else {
      try {
        onExpire();
      } catch (error) {
        console.error('realtime: onExpire threw:', error);
      }
    }
  };
  schedule(authorizedAt + maxAgeMs - Date.now());
  return {
    cancel(): void {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** Builds an SSE authorizer from `AuthOptions`. */
export function createAuthorizer<P>(auth: AuthOptions<P>) {
  return async (
    input: HeaderInput,
    extra?: Partial<AuthContext>
  ): Promise<Authorized<P> | Unauthorized> => {
    const { credential: cred, reason } = classifySseCredential(input, {
      cookieName: auth.cookieName
    });
    const ctx: AuthContext = {
      transport: 'sse',
      request:
        typeof Request !== 'undefined' && input instanceof Request
          ? input
          : undefined,
      ...extra
    };
    if (!cred) {
      const failureReason = reason ?? 'missing';
      notifyFailure(auth, { reason: failureReason, transport: 'sse' });
      return unauthorized(failureReason);
    }
    return verifyWith(cred, auth.verify, ctx, auth);
  };
}

/** Normalized WebSocket authorization input. */
export interface WebSocketAuthorizeInput {
  url: string | URL;
  headers?: HeaderInput;
  ip?: string;
  origin?: string;
  request?: Request;
}

export interface NormalizedWebSocketInput {
  url: string;
  headers?: HeaderInput;
  ip?: string;
  origin?: string;
  request?: Request;
}

/** Accepts a Fetch `Request` or a WebSocketAuthorizeInput-shaped object
 * (Bun `req`, Node `IncomingMessage` + explicit url, …). */
export function normalizeWebSocketInput(
  input: WebSocketAuthorizeInput | Request
): NormalizedWebSocketInput {
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return {
      url: input.url,
      headers: input.headers,
      origin: input.headers.get('origin') ?? undefined,
      request: input
    };
  }
  const record = input as WebSocketAuthorizeInput;
  const headers = record.headers ?? record.request?.headers;
  return {
    url: record.url instanceof URL ? record.url.toString() : String(record.url),
    headers,
    ip: record.ip,
    origin:
      record.origin ??
      (headers ? readHeader(headers, 'origin') : undefined),
    request: record.request
  };
}

/** Builds a WebSocket authorizer from `WebSocketAuthOptions`. */
export function createWebSocketAuthorizer<P>(auth: WebSocketAuthOptions<P>) {
  return async (
    input: WebSocketAuthorizeInput | Request,
    extra?: Partial<AuthContext>
  ): Promise<Authorized<P> | Unauthorized> => {
    const norm = normalizeWebSocketInput(input);
    const cred = extractTicketCredential({
      url: norm.url,
      headers: norm.headers,
      queryParam: auth.queryParam,
      cookieName: auth.cookieName
    });
    const ctx: AuthContext = {
      transport: 'websocket',
      request: norm.request,
      query: parseQueryParams(norm.url),
      ip: norm.ip,
      origin: norm.origin,
      audience: auth.audience,
      ...extra
    };
    if (!cred) {
      notifyFailure(auth, { reason: 'missing', transport: 'websocket' });
      return unauthorized('missing');
    }
    return verifyWith(cred, auth.verify, ctx, auth);
  };
}

/** What a ticket records, per the Heroku guide: the account/user identity
 * (here, the app's principal), the audience it was minted for, the
 * requesting client IP, and issue/expiry timestamps. */
export interface TicketClaims<P = unknown> {
  principal: P;
  audience: string;
  ip?: string;
  issuedAt: number;
  expiresAt: number;
  meta?: Record<string, unknown>;
}

export interface TicketIssueInput<P = unknown> {
  principal: P;
  audience: string;
  ip?: string;
  ttlMs: number;
  meta?: Record<string, unknown>;
}

/** Why a ticket could not be redeemed. Mirrors the ticket-shaped subset of
 * `AuthFailureReason`, for store-level reporting. `'reused'` means the
 * ticket was already consumed (or revoked/unknown; see `consumeDetailed`). */
export type TicketFailureReason =
  | 'reused'
  | 'expired'
  | 'audience_mismatch'
  | 'ip_mismatch';

export type TicketConsumeResult<P = unknown> =
  | { ok: true; claims: TicketClaims<P> }
  | { ok: false; reason: TicketFailureReason };

/**
 * Server-side ticket storage. `consume` MUST be atomic (check-and-delete in
 * one step) so a ticket can never be redeemed twice, and must enforce the
 * audience/IP/expiry checks it is given. Multi-instance deployments back
 * this with Redis or a database; `MemoryTicketStore` (below) covers the
 * single-process case.
 */
export interface TicketStore<P = unknown> {
  issue(
    input: TicketIssueInput<P>
  ):
    | { ticket: string; expiresAt: number }
    | Promise<{ ticket: string; expiresAt: number }>;
  consume(
    ticket: string,
    check: { ip?: string; audience?: string }
  ): TicketClaims<P> | null | Promise<TicketClaims<P> | null>;
  /**
   * Like `consume`, but reports *why* redemption failed. Optional: stores
   * without it fall back to `consume` + a `'reused'` guess for failures
   * (never-issued and already-consumed tickets are indistinguishable
   * without a tombstone). Implementations should keep a tombstone of
   * consumed tickets until their original expiry to tell reuse apart.
   */
  consumeDetailed?(
    ticket: string,
    check: { ip?: string; audience?: string }
  ):
    | TicketConsumeResult<P>
    | Promise<TicketConsumeResult<P>>;
  revoke(ticket: string): void | Promise<void>;
}

function randomTicketId(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new CashflowError('randomTicketId: no secure RNG available');
}

/**
 * In-process ticket store: opaque random tickets, single-use (burned on any
 * presentation after lookup, so replay probes cannot succeed later), lazy
 * expiry sweep. Consumed tickets leave a tombstone until their original
 * expiry so `consumeDetailed` can report `'reused'` instead of a generic
 * miss. Single-process only. See `TicketStore` for multi-instance.
 */
export class MemoryTicketStore<P = unknown> implements TicketStore<P> {
  private tickets = new Map<string, TicketClaims<P>>();
  /** ticket -> expiresAt of the already-consumed ticket it came from. */
  private consumed = new Map<string, number>();
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  issue(
    input: TicketIssueInput<P>
  ): { ticket: string; expiresAt: number } {
    this.sweep();
    const issuedAt = this.now();
    const claims: TicketClaims<P> = {
      principal: input.principal,
      audience: input.audience,
      ip: input.ip,
      issuedAt,
      expiresAt: issuedAt + input.ttlMs,
      meta: input.meta
    };
    const ticket = randomTicketId();
    this.tickets.set(ticket, claims);
    return { ticket, expiresAt: claims.expiresAt };
  }

  consume(
    ticket: string,
    check: { ip?: string; audience?: string }
  ): TicketClaims<P> | null {
    const result = this.consumeDetailed(ticket, check);
    return result.ok ? result.claims : null;
  }

  consumeDetailed(
    ticket: string,
    check: { ip?: string; audience?: string }
  ): TicketConsumeResult<P> {
    const claims = this.tickets.get(ticket);
    if (!claims) {
      // No live ticket: either already consumed/revoked (tombstone) or
      // never issued. Both report 'reused', which is indistinguishable without a
      // record, and the distinction must not leak either way.
      return { ok: false, reason: 'reused' };
    }
    // Single-use: burn on presentation (leaving a tombstone), whatever
    // the checks decide.
    this.tickets.delete(ticket);
    this.consumed.set(ticket, claims.expiresAt);
    if (this.now() >= claims.expiresAt) {
      return { ok: false, reason: 'expired' };
    }
    if (check.audience !== undefined && check.audience !== claims.audience) {
      return { ok: false, reason: 'audience_mismatch' };
    }
    if (
      check.ip !== undefined &&
      claims.ip !== undefined &&
      check.ip !== claims.ip
    ) {
      return { ok: false, reason: 'ip_mismatch' };
    }
    return { ok: true, claims };
  }

  revoke(ticket: string): void {
    const claims = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (claims) this.consumed.set(ticket, claims.expiresAt);
  }

  private sweep(): void {
    const now = this.now();
    for (const [ticket, claims] of this.tickets) {
      if (now >= claims.expiresAt) this.tickets.delete(ticket);
    }
    for (const [ticket, expiresAt] of this.consumed) {
      if (now >= expiresAt) this.consumed.delete(ticket);
    }
  }
}

export interface TicketAuthOptions<P> extends AuthHooks<P> {
  store: TicketStore<P>;
  /** Audience tickets are minted for (required, e.g. the route name). A
   * ticket presented to a different audience is rejected (and burned). */
  audience: string;
  /** URL query parameter carrying the ticket (required). */
  queryParam: string;
  /** Cookie carrying the ticket, in addition to the query parameter. */
  cookieName?: string;
  /** Ticket lifetime in ms (required, positive). Keep short. */
  ttlMs: number;
  /** `'strict'` (default) binds tickets to the issuing IP when both sides
   * have one; `'ignore'` for proxies that rewrite the apparent IP. */
  ipBinding?: 'strict' | 'ignore';
  /** Extra app check on the consumed claims (e.g. tenant params). */
  verifyClaims?: (
    claims: TicketClaims<P>,
    ctx: AuthContext
  ) => boolean | Promise<boolean>;
  principalKey?: (principal: P) => unknown;
  canAccessEvent?: CanAccessEvent<P>;
  maxConnectionAgeMs?: number;
  revalidate?: Revalidate<P>;
}

/** Ticket issuing + verification bundle. Pass it (or `asAuthOptions()`)
 * wherever `WebSocketAuthOptions` is accepted. */
export interface TicketAuth<P> extends WebSocketAuthOptions<P> {
  issueTicket(
    principal: P,
    ctx?: { ip?: string; meta?: Record<string, unknown> }
  ): Promise<{ ticket: string; expiresAt: number }>;
  verifyTicket(cred: Credential, ctx: AuthContext): Promise<P | null>;
  /** Like `verifyTicket`, but reports the failure reason instead of null. */
  redeemTicket(
    cred: Credential,
    ctx: AuthContext
  ): Promise<
    | { ok: true; principal: P }
    | { ok: false; reason: AuthFailureReason }
  >;
  /** `Set-Cookie` value delivering the ticket by cookie (requires
   * `cookieName`; `Max-Age` derives from `ttlMs`). */
  ticketCookieHeader(
    ticket: string,
    opts?: Partial<CookieOptions>
  ): string;
  asAuthOptions(): WebSocketAuthOptions<P>;
}

/**
 * Creates ticket-based WebSocket auth. The app authenticates the user by its
 * normal means, calls `issueTicket(principal, { ip })`, and returns the
 * ticket (JSON and/or cookie); the client presents it at handshake and
 * `verifyTicket` redeems it exactly once.
 */
export function createTicketAuth<P>(
  opts: TicketAuthOptions<P>
): TicketAuth<P> {
  if (!opts || typeof opts !== 'object') {
    throw new CashflowError(
      'createTicketAuth requires options ({ store, audience, queryParam, ttlMs })'
    );
  }
  if (
    !opts.store ||
    typeof opts.store.issue !== 'function' ||
    typeof opts.store.consume !== 'function' ||
    typeof opts.store.revoke !== 'function'
  ) {
    throw new CashflowError(
      'createTicketAuth requires a TicketStore with issue/consume/revoke'
    );
  }
  if (!opts.audience || !String(opts.audience).trim()) {
    throw new CashflowError('createTicketAuth requires a non-empty `audience`');
  }
  if (!opts.queryParam || !String(opts.queryParam).trim()) {
    throw new CashflowError(
      'createTicketAuth requires a non-empty `queryParam`'
    );
  }
  if (!Number.isFinite(opts.ttlMs) || opts.ttlMs <= 0) {
    throw new CashflowError('createTicketAuth requires a positive `ttlMs`');
  }
  if (
    opts.ipBinding !== undefined &&
    opts.ipBinding !== 'strict' &&
    opts.ipBinding !== 'ignore'
  ) {
    throw new CashflowError(
      "createTicketAuth `ipBinding` must be 'strict' or 'ignore'"
    );
  }
  if (opts.verifyClaims !== undefined && typeof opts.verifyClaims !== 'function') {
    throw new CashflowError('createTicketAuth `verifyClaims` must be a function');
  }
  validateHooks(opts);
  const ipBinding = opts.ipBinding ?? 'strict';

  const redeemTicket = async (
    cred: Credential,
    ctx: AuthContext
  ): Promise<
    { ok: true; principal: P } | { ok: false; reason: AuthFailureReason }
  > => {
    if (cred.kind !== 'ticket-query' && cred.kind !== 'ticket-cookie') {
      return { ok: false, reason: 'invalid' };
    }
    const check = {
      audience: opts.audience,
      ip: ipBinding === 'strict' ? ctx.ip : undefined
    };
    let result: TicketConsumeResult<P>;
    if (typeof opts.store.consumeDetailed === 'function') {
      result = await opts.store.consumeDetailed(cred.token, check);
    } else {
      const claims = await opts.store.consume(cred.token, check);
      result = claims
        ? { ok: true, claims }
        : { ok: false, reason: 'reused' };
    }
    if (!result.ok) return { ok: false, reason: result.reason };
    const { claims } = result;
    if (claims.audience !== opts.audience) {
      return { ok: false, reason: 'audience_mismatch' };
    }
    if (opts.verifyClaims) {
      let ok = false;
      try {
        ok = await opts.verifyClaims(claims, ctx);
      } catch {
        ok = false;
      }
      if (!ok) return { ok: false, reason: 'claims_rejected' };
    }
    // Principals must be truthy, matching `verifyWith` in the authorizer.
    if (!claims.principal) return { ok: false, reason: 'invalid' };
    return { ok: true, principal: claims.principal };
  };

  const verifyTicket = async (
    cred: Credential,
    ctx: AuthContext
  ): Promise<P | null> => {
    const result = await redeemTicket(cred, ctx);
    return result.ok ? result.principal : null;
  };

  const authOptions: WebSocketAuthOptions<P> = {
    queryParam: opts.queryParam,
    cookieName: opts.cookieName,
    audience: opts.audience,
    verify: async (cred, ctx) => {
      const result = await redeemTicket(cred, ctx);
      if (!result.ok) {
        // Record the precise reason so verifyWith surfaces it instead of a
        // generic 'invalid' (including for the onAuthFailure hook).
        setTicketFailureReason(ctx, result.reason);
        return null;
      }
      return result.principal;
    },
    principalKey: opts.principalKey,
    canAccessEvent: opts.canAccessEvent,
    maxConnectionAgeMs: opts.maxConnectionAgeMs,
    revalidate: opts.revalidate,
    revokeCredential: (ticket) => opts.store.revoke(ticket),
    onAuthFailure: opts.onAuthFailure,
    onAuthSuccess: opts.onAuthSuccess
  };

  return {
    ...authOptions,
    verifyTicket,
    redeemTicket,
    async issueTicket(principal, ctx = {}) {
      return opts.store.issue({
        principal,
        audience: opts.audience,
        ip: ctx.ip,
        ttlMs: opts.ttlMs,
        meta: ctx.meta
      });
    },
    ticketCookieHeader(ticket, cookieOpts = {}) {
      if (!opts.cookieName) {
        throw new CashflowError(
          'ticketCookieHeader requires `cookieName` in createTicketAuth options'
        );
      }
      return serializeCookie(opts.cookieName, ticket, {
        maxAgeSeconds: Math.ceil(opts.ttlMs / 1000),
        ...cookieOpts
      });
    },
    asAuthOptions() {
      return authOptions;
    }
  };
}
