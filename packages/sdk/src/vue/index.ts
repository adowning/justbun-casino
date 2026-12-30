import {
  computed,
  getCurrentInstance,
  inject,
  onScopeDispose,
  provide,
  ref,
  shallowRef,
  type InjectionKey,
  type Ref,
} from 'vue';
import { CashflowClient } from 'realtime/client';
import { CashflowSocketAdapter } from 'realtime/websocket';
import type { EventMap } from 'realtime';
import {
  type ContractEventMap,
  type HttpEndpointConfig,
  type RealtimeEventConfig,
} from '../contract.ts';
import { createHttpClient, HttpUnauthorizedError, type HttpClient, type FetchLike } from '../http.ts';

export type SdkStatus = 'idle' | 'authenticating' | 'authenticated' | 'unauthorized' | 'error';

export interface SdkConfig {
  baseUrl: string;
  ssePath?: string;
  loginPath?: string;
  logoutPath?: string;
  username?: string;
  password?: string;
  fetchFn?: FetchLike;
}

export type SdkContract = {
  readonly http: Record<string, HttpEndpointConfig>;
  readonly events: Record<string, RealtimeEventConfig>;
  toEventMap(): Record<string, unknown>;
};

type EventsOf<TContract extends SdkContract> = ContractEventMap<TContract['events']>;

type EventKey<TContract extends SdkContract> = keyof EventsOf<TContract>;

type EventData<TContract extends SdkContract, K extends EventKey<TContract>> =
  EventsOf<TContract>[K] extends { data: infer TData } ? TData : unknown;

export interface Sdk<TContract extends SdkContract = SdkContract> {
  readonly contract: TContract;
  readonly status: Ref<SdkStatus>;
  readonly error: Ref<unknown>;
  readonly http: HttpClient<TContract>;
  readonly eventMap: EventsOf<TContract>;
  login(username?: string, password?: string): Promise<void>;
  logout(): Promise<void>;
  createSseClient(onUnauthorized?: () => void): CashflowClient<EventMap>;
  createWebSocketAdapter(): CashflowSocketAdapter<EventsOf<TContract>>;
}

const SDK_KEY: InjectionKey<Sdk<any>> = Symbol('@cashflow/sdk');
let currentSdk: Sdk<any> | undefined;

export const createSdk = <TContract extends SdkContract>(
  contract: TContract,
  config: SdkConfig
): Sdk<TContract> => {
  const status = ref<SdkStatus>('idle');
  const error = shallowRef<unknown>(undefined);
  const eventMap: EventsOf<TContract> = contract.toEventMap() as EventsOf<TContract>;
  let username = config.username;
  let password = config.password;
  const doFetch = config.fetchFn ?? fetch;
  const baseUrl = config.baseUrl.replace(/\/$/, '');
  const loginPath = config.loginPath ?? '/auth/login';
  const logoutPath = config.logoutPath ?? '/auth/logout';

  const http = createHttpClient(contract, {
    baseUrl,
    fetchFn: (input, init) => {
      const p = doFetch(input, init);
      return p.then((response) => {
        if (response.status === 401) {
          status.value = 'unauthorized';
        }
        return response;
      });
    },
  });

  const login = async (nextUsername?: string, nextPassword?: string): Promise<void> => {
    const user = nextUsername ?? username;
    const pass = nextPassword ?? password;
    if (user === undefined || pass === undefined) {
      throw new Error('SDK login requires username and password');
    }
    username = user;
    password = pass;
    status.value = 'authenticating';
    error.value = undefined;
    try {
      const response = await doFetch(`${baseUrl}${loginPath}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
      });
      if (response.status === 401) {
        status.value = 'unauthorized';
        error.value = new HttpUnauthorizedError();
        throw error.value;
      }
      if (!response.ok) {
        status.value = 'error';
        error.value = new Error(`Login failed: HTTP ${response.status}`);
        throw error.value;
      }
      status.value = 'authenticated';
    } catch (e) {
      if (status.value !== 'unauthorized' && status.value !== 'error') {
        status.value = 'error';
        error.value = e;
      }
      throw e;
    }
  };

  const logout = async (): Promise<void> => {
    const response = await doFetch(`${baseUrl}${logoutPath}`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!response.ok) {
      status.value = 'error';
      error.value = new Error(`Logout failed: HTTP ${response.status}`);
      throw error.value;
    }
    status.value = 'idle';
    error.value = undefined;
  };

  const createSseClient = (
    onUnauthorized?: () => void
  ): CashflowClient<EventMap> =>
    CashflowClient.init(eventMap as EventMap, {
      credentials: 'include',
      ...(config.fetchFn ? { fetchFn: config.fetchFn as typeof fetch } : {}),
      onUnauthorized: () => {
        status.value = 'unauthorized';
        onUnauthorized?.();
      },
    }).prepare(`${baseUrl}${config.ssePath ?? '/sse'}`, { method: 'GET' });

  const createWebSocketAdapter = (): CashflowSocketAdapter<EventsOf<TContract>> =>
    new CashflowSocketAdapter<EventsOf<TContract>>(eventMap);

  const sdk: Sdk<TContract> = {
    contract,
    status,
    error,
    http,
    eventMap,
    login,
    logout,
    createSseClient,
    createWebSocketAdapter,
  };
  if (getCurrentInstance()) provide(SDK_KEY, sdk);
  currentSdk = sdk;
  return sdk;
};

export const useSdk = <TContract extends SdkContract = SdkContract>(): Sdk<TContract> => {
  const sdk = getCurrentInstance() ? inject(SDK_KEY, undefined) ?? currentSdk : currentSdk;
  if (!sdk) throw new Error('useSdk called outside createSdk');
  return sdk as Sdk<TContract>;
};

export interface UseHttpResult<TContract extends SdkContract> {
  call: <K extends keyof TContract['http']>(
    key: K,
    ...args: any[]
  ) => Promise<any>;
  status: Ref<SdkStatus>;
  error: Ref<unknown>;
}

export const useHttp = <TContract extends SdkContract = SdkContract>(): UseHttpResult<TContract> => {
  const sdk = useSdk<TContract>();
  return {
    call: ((key: keyof TContract['http'], ...args: unknown[]) =>
      (sdk.http as Record<string, (...a: unknown[]) => Promise<unknown>>)[key as string]!(
        ...args
      )) as UseHttpResult<TContract>['call'],
    status: computed(() => sdk.status.value) as Ref<SdkStatus>,
    error: computed(() => sdk.error.value) as Ref<unknown>,
  };
};

export interface UseSseResult<TContract extends SdkContract = SdkContract> {
  start(): Promise<void>;
  stop(): void;
  on<K extends EventKey<TContract>>(
    type: K,
    handler: (data: EventData<TContract, K>) => void
  ): void;
  status: Ref<SdkStatus>;
  error: Ref<unknown>;
}

export const useSse = <TContract extends SdkContract = SdkContract>(): UseSseResult<TContract> => {
  const sdk = useSdk<TContract>();
  const client = sdk.createSseClient();
  const status = computed(() => sdk.status.value) as Ref<SdkStatus>;
  const error = computed(() => sdk.error.value) as Ref<unknown>;
  const stop = () => client.close();
  onScopeDispose(stop);
  return {
    start: () => client.stream(),
    stop,
    on: (type, handler) => {
      client.on(type as never, handler as never);
    },
    status,
    error,
  };
};

export interface UseWebSocketResult<TContract extends SdkContract = SdkContract> {
  connect(url?: string): Promise<void>;
  disconnect(): void;
  on<K extends EventKey<TContract>>(
    type: K,
    handler: (data: EventData<TContract, K>) => void
  ): void;
  emit<K extends EventKey<TContract>>(
    type: K,
    data: EventData<TContract, K>
  ): Promise<boolean>;
  request<K extends EventKey<TContract>>(
    type: K,
    data: EventData<TContract, K>
  ): Promise<unknown>;
  status: Ref<SdkStatus>;
  error: Ref<unknown>;
}

export const useWebSocket = <TContract extends SdkContract = SdkContract>(): UseWebSocketResult<TContract> => {
  const sdk = useSdk<TContract>();
  const adapter = sdk.createWebSocketAdapter();
  const status = computed(() => sdk.status.value) as Ref<SdkStatus>;
  const error = computed(() => sdk.error.value) as Ref<unknown>;
  let socket: WebSocket | undefined;
  const disconnect = () => {
    socket?.close();
    socket = undefined;
  };
  onScopeDispose(disconnect);
  return {
    connect: (url?: string) => {
      const target = url ?? '';
      if (typeof WebSocket === 'undefined') return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        socket = new WebSocket(target);
        socket.addEventListener('message', (event) => {
          adapter.handleMessage(String(event.data));
        });
        socket.addEventListener('open', () => resolve());
        socket.addEventListener('error', (event) => {
          error.value = event;
          status.value = 'error';
          reject(event);
        });
        socket.addEventListener('close', (event) => {
          if (event.code === 1008 || event.code === 1006) {
            status.value = 'unauthorized';
          }
        });
      });
    },
    disconnect,
    on: (type, handler) => {
      adapter.on(type as never, handler as never);
    },
    emit: (type, data) => {
      if (!socket) return Promise.resolve(false);
      return adapter.send(type as never, data as never, (message) => socket?.send(message));
    },
    request: (type, data) => {
      if (!socket) return Promise.reject(new Error('WebSocket is not connected'));
      return adapter.request(type as never, data as never, (message) => socket?.send(message));
    },
    status,
    error,
  };
};

export type { HttpEndpointConfig, RealtimeEventConfig };
