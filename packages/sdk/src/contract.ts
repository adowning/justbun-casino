import type { BaseEvent, EventMap } from 'realtime';
import type { StandardSchemaV1 } from '@standard-schema/spec';

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'DELETE'
  | 'PATCH'
  | 'OPTIONS'
  | 'HEAD';

export interface HttpEndpointConfig<
  TData = unknown,
  TResponse = unknown,
> {
  method: HttpMethod;
  path: string;
  data?: StandardSchemaV1<TData>;
  response?: StandardSchemaV1<TResponse>;
}

export interface RealtimeEventConfig<
  TData = unknown,
  TResponse = unknown,
> extends Omit<BaseEvent, 'type' | 'data' | 'response' | 'schema' | 'responseSchema'> {
  data?: StandardSchemaV1<TData>;
  response?: StandardSchemaV1<TResponse>;
}

export interface ContractDefinition<
  THttp extends Record<string, HttpEndpointConfig> = Record<string, never>,
  TEvents extends Record<string, RealtimeEventConfig> = Record<string, never>,
> {
  http: THttp;
  events: TEvents;
}

export type ContractEventMap<
  TEvents extends Record<string, RealtimeEventConfig>,
> = {
  [K in keyof TEvents & string]: { type: K } &
    Omit<TEvents[K], 'data' | 'response'> & {
      schema: TEvents[K]['data'] extends StandardSchemaV1 ? TEvents[K]['data'] : undefined;
      responseSchema: TEvents[K]['response'] extends StandardSchemaV1 ? TEvents[K]['response'] : undefined;
    } &
    (TEvents[K]['data'] extends infer S extends StandardSchemaV1
      ? { data: StandardSchemaV1.InferOutput<S> }
      : {}) &
    (TEvents[K]['response'] extends infer R extends StandardSchemaV1
      ? { response: StandardSchemaV1.InferOutput<R> }
      : {});
};

export interface Contract<THttp extends Record<string, HttpEndpointConfig>, TEvents extends Record<string, RealtimeEventConfig>> {
  readonly http: THttp;
  readonly events: TEvents;
  toEventMap(): ContractEventMap<TEvents>;
}

export const defineContract = <
  T extends ContractDefinition<Record<string, HttpEndpointConfig>, Record<string, RealtimeEventConfig>>,
>(definition: T): Contract<T['http'], T['events']> => {
  const toEventMap = (): ContractEventMap<T['events']> => {
    const map: EventMap = {};
    for (const [type, config] of Object.entries(definition.events)) {
      map[type] = {
        ...config,
        type,
        schema: config.data,
        responseSchema: config.response,
      };
    }
    return map as ContractEventMap<T['events']>;
  };

  return { http: definition.http, events: definition.events, toEventMap };
};

defineContract.http = <TDef extends HttpEndpointConfig>(config: TDef): TDef => config;
defineContract.event = <TDef extends RealtimeEventConfig>(config: TDef): TDef => config;
