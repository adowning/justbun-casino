import { Hono } from "hono";
import { cors } from "hono/cors";
import { usersHandler } from './users';

export type Ctx = {
  req: Request;
  url: URL;
  params: Record<string, string>;
};

export type Handler = (ctx: Ctx) => Response | Promise<Response>;

export type Route = {
  method: string;
  path: string;
  handler: Handler;
};

export type CreateServerOptions = {
  port?: number;
  hostname?: string;
  routes?: Route[];
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

const buildApp = (routes: Route[] = []): Hono => {
  const instance = new Hono();
  instance.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["*"],
    }),
  );
  instance.get("/", () => json({ name: "justbun-casino", ok: true }));
  instance.get("/api/health", () => json({ ok: true, service: "justbun-api" }));
  instance.route('/api/users', usersHandler);
  for (const route of routes) {
    instance.on(route.method, route.path, (c) =>
      route.handler({
        req: c.req.raw,
        url: new URL(c.req.url),
        params: c.req.param() as Record<string, string>,
      }),
    );
  }
  instance.notFound(() => json({ error: "not found" }, 404));
  return instance;
};

export const app = buildApp();

const websocket: Bun.WebSocketHandler<undefined> = {
  open(ws) {
    ws.send(JSON.stringify({ type: "connected" }));
  },
  message(ws, message) {
    const data =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    ws.send(JSON.stringify({ type: "echo", data }));
  },
};

export function createServer(opts: CreateServerOptions = {}): Bun.Server<undefined> {
  const instance = buildApp(opts.routes ?? []);

  return Bun.serve<undefined>({
    port: opts.port ?? 8080,
    hostname: opts.hostname,
    websocket,
    fetch(req, server) {
      if (req.method === "GET" && new URL(req.url).pathname === "/ws") {
        return server.upgrade(req)
          ? undefined
          : json({ error: "upgrade failed" }, 400);
      }
      return instance.fetch(req);
    },
  });
}
