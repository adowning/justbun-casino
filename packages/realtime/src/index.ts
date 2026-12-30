// src/client.ts
export * from "./builder";
export * from "./types/core";
export {
  clearCookie,
  createTicketAuth,
  extractCredentials,
  extractTicketCredential,
  isAuthorized,
  serializeCookie
} from './auth';
export type {
  AccessContext,
  AuthFailureHook,
  AuthFailureInfo,
  AuthFailureReason,
  AuthHooks,
  AuthSuccessHook,
  AuthSuccessInfo,
  AuthContext,
  AuthOptions,
  Authorized,
  CanAccessEvent,
  CookieOptions,
  Credential,
  HeaderInput,
  Revalidate,
  TicketConsumeResult,
  TicketFailureReason,
  Unauthorized,
  WebSocketAuthOptions,
  WebSocketAuthorizeInput
} from './auth';
