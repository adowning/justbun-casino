import type { AuthOptions, Credential, WebSocketAuthOptions } from 'realtime/server';

export interface SdkPrincipal {
  username: string;
}

export type VerifyCredentials<P = SdkPrincipal> = (
  username: string,
  password: string
) => P | null | Promise<P | null>;

export interface SdkAuthOptions<P = SdkPrincipal> {
  cookieName?: string;
  loginPath?: string;
  logoutPath?: string;
  ttlMs?: number;
  now?: () => number;
  verifyCredentials: VerifyCredentials<P>;
  secureCookie?: boolean;
}

export interface SdkAuth<P = SdkPrincipal> {
  readonly cookieName: string;
  readonly loginPath: string;
  readonly logoutPath: string;
  readonly sseAuth: AuthOptions<P>;
  readonly webSocketAuth: WebSocketAuthOptions<P>;
  /** HTTP middleware. It resolves the Credential from a cookie or a Bearer
   * header. It returns `null` when the request has no usable Credential. */
  authorizeHttpRequest(request: Request): Promise<P | null>;
  login(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
  handle(request: Request): Promise<Response | null>;
  verify(cred: Credential): Promise<P | null>;
  revoke(token: string): void;
}

const generateToken = (): string =>
  crypto.randomUUID() + crypto.randomUUID();

const readHeader = (headers: Headers, name: string): string | undefined =>
  headers.get(name) ?? undefined;

const parseCookieHeader = (header: string, name: string): string | undefined => {
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value !== '') return value;
  }
  return undefined;
};

const serializeCookie = (
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; secure: boolean; sameSite: string; path: string }
): string =>
  `${name}=${value}; Max-Age=${opts.maxAgeSeconds}; HttpOnly; ${opts.secure ? 'Secure; ' : ''}SameSite=${opts.sameSite}; Path=${opts.path}`;

const clearCookie = (name: string, opts: { secure: boolean; path: string }): string =>
  `${name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; ${opts.secure ? 'Secure; ' : ''}Path=${opts.path}`;

export const createSdkAuth = <P = SdkPrincipal>(
  options: SdkAuthOptions<P>
): SdkAuth<P> => {
  const cookieName = options.cookieName ?? 'cashflow_credential';
  const loginPath = options.loginPath ?? '/auth/login';
  const logoutPath = options.logoutPath ?? '/auth/logout';
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const now = options.now ?? (() => Date.now());
  const secureCookie = options.secureCookie ?? true;
  const credentials = new Map<string, { principal: P; expiresAt: number }>();

  const issue = (principal: P) => {
    const issuedAt = now();
    for (const [storedToken, record] of credentials) {
      if (record.expiresAt <= issuedAt) credentials.delete(storedToken);
    }
    const token = generateToken();
    credentials.set(token, { principal, expiresAt: issuedAt + ttlMs });
    return {
      token,
      cookie: serializeCookie(cookieName, token, {
        maxAgeSeconds: Math.floor(ttlMs / 1000),
        secure: secureCookie,
        sameSite: 'Lax',
        path: '/',
      }),
    };
  };

  const revoke = (token: string) => {
    credentials.delete(token);
  };

  const resolve = (token: string): P | null => {
    const record = credentials.get(token);
    if (!record) return null;
    if (record.expiresAt <= now()) {
      credentials.delete(token);
      return null;
    }
    return record.principal;
  };

  /** Only opaque SDK Credentials from a cookie or a Bearer header are
   * accepted. Query parameter tickets are never valid SDK Credentials. */
  const verify = async (cred: Credential): Promise<P | null> => {
    if (cred.kind === 'ticket-query') return null;
    return credentials.has(cred.token) ? resolve(cred.token) : null;
  };

  const authorizeHttpRequest = async (request: Request): Promise<P | null> => {
    const authorization = readHeader(request.headers, 'authorization');
    if (authorization !== undefined) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
      return match ? verify({ kind: 'bearer', token: match[1]! }) : null;
    }
    const cookie = readHeader(request.headers, 'cookie');
    const token = cookie !== undefined ? parseCookieHeader(cookie, cookieName) : undefined;
    return token !== undefined ? verify({ kind: 'cookie', token }) : null;
  };

  const sseAuth: AuthOptions<P> = { cookieName, verify };
  const webSocketAuth: WebSocketAuthOptions<P> = {
    queryParam: 'ticket',
    cookieName,
    verify,
    revokeCredential: (token) => revoke(token),
  };

  const unauthorized = (): Response =>
    new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer',
        'cache-control': 'no-store',
      },
    });

  const invalidRequest = (): Response =>
    new Response(JSON.stringify({ error: 'invalid_request' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });

  const login = async (request: Request): Promise<Response> => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return invalidRequest();
    }
    if (
      typeof body !== 'object' ||
      body === null ||
      typeof (body as { username?: unknown }).username !== 'string' ||
      typeof (body as { password?: unknown }).password !== 'string'
    ) {
      return invalidRequest();
    }
    const { username, password } = body as { username: string; password: string };
    const principal = await options.verifyCredentials(username, password);
    if (principal === null) return unauthorized();
    const { cookie } = issue(principal);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': cookie,
        'cache-control': 'no-store',
      },
    });
  };

  const logout = async (request: Request): Promise<Response> => {
    const cookie = readHeader(request.headers, 'cookie');
    if (cookie !== undefined) {
      const token = parseCookieHeader(cookie, cookieName);
      if (token !== undefined) revoke(token);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': clearCookie(cookieName, {
          secure: secureCookie,
          path: '/',
        }),
        'cache-control': 'no-store',
      },
    });
  };

  const handle = async (request: Request): Promise<Response | null> => {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === loginPath) return login(request);
    if (request.method === 'POST' && path === logoutPath) return logout(request);
    return null;
  };

  return {
    cookieName,
    loginPath,
    logoutPath,
    sseAuth,
    webSocketAuth,
    authorizeHttpRequest,
    login,
    logout,
    handle,
    verify,
    revoke,
  };
};
