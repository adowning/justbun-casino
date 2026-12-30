import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { HttpEndpointConfig } from './contract.ts';

export class HttpValidationError extends Error {
  constructor(
    message: string,
    readonly direction: 'request' | 'response',
    readonly issues: ReadonlyArray<StandardSchemaV1.Issue>
  ) {
    super(message);
    this.name = 'HttpValidationError';
  }
}

export class HttpUnauthorizedError extends Error {
  constructor() {
    super('Unauthorized');
    this.name = 'HttpUnauthorizedError';
  }
}

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface HttpClientConfig {
  baseUrl: string;
  fetchFn?: FetchLike;
  credentials?: RequestCredentials;
}

type EndpointResult<E> =
  E extends { response: StandardSchemaV1<infer TResponse> }
    ? TResponse
    : unknown;

type EndpointInput<E> =
  E extends { data: StandardSchemaV1<infer TData> }
    ? TData
    : undefined;

export type HttpClient<TContract extends { http: Record<string, HttpEndpointConfig> }> = {
  [K in keyof TContract['http']]: (
    ...args: EndpointInput<TContract['http'][K]> extends undefined
      ? []
      : [data: EndpointInput<TContract['http'][K]>]
  ) => Promise<EndpointResult<TContract['http'][K]>>;
};

const validate = async <T>(
  schema: StandardSchemaV1<T> | undefined,
  value: unknown,
  direction: 'request' | 'response'
): Promise<T> => {
  if (!schema) return value as T;
  const result = await schema['~standard'].validate(value);
  if ('issues' in result && result.issues) {
    throw new HttpValidationError(
      `Invalid HTTP ${direction}`,
      direction,
      result.issues
    );
  }
  return result.value as T;
};

export const createHttpClient = <
  TContract extends { http: Record<string, HttpEndpointConfig> },
>(
  contract: TContract,
  config: HttpClientConfig
): HttpClient<TContract> => {
  const doFetch = config.fetchFn ?? fetch;
  const client: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

  for (const [name, endpoint] of Object.entries(contract.http)) {
    client[name] = async (...args: unknown[]) => {
      const hasBody =
        endpoint.method !== 'GET' &&
        endpoint.method !== 'HEAD' &&
        endpoint.data !== undefined;
      const data = hasBody ? await validate(endpoint.data, args[0], 'request') : undefined;
      const url = `${config.baseUrl.replace(/\/$/, '')}${endpoint.path}`;
      const response = await doFetch(url, {
        method: endpoint.method,
        credentials: config.credentials ?? 'include',
        ...(data !== undefined
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(data),
            }
          : {}),
      });
      if (response.status === 401) throw new HttpUnauthorizedError();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const json: unknown = await response.json();
      return validate(endpoint.response, json, 'response');
    };
  }

  return client as HttpClient<TContract>;
};
