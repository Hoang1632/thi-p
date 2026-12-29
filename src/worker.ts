import { Hono } from "hono";

export type AppEnv = {
  Bindings: Env;
};

export function createApp() {
  const app = new Hono<AppEnv>();

  app.get("/health", (c) => {
    return c.json(
      {
        status: "ok",
        service: "wedding-core",
        apiVersion: "1",
      },
      200,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  app.notFound((c) => {
    return c.json(
      {
        error: "NOT_FOUND",
        message: "Resource not found",
      },
      404,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  app.onError((err, c) => {
    console.error(
      JSON.stringify({
        message: "unhandled_worker_error",
        path: new URL(c.req.url).pathname,
        error: err instanceof Error ? err.message : "Unknown error",
      }),
    );
    return c.json(
      {
        error: "INTERNAL_SERVER_ERROR",
        message: "Internal server error",
      },
      500,
      {
        "Cache-Control": "no-store",
      },
    );
  });

  return app;
}

const app = createApp();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
