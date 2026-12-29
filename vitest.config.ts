import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            SESSION_SECRET: "test-session-secret-0123456789abcdef",
            TOKEN_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
            BOOTSTRAP_ADMIN_KEY: "test-bootstrap-key-0123456789",
            PUBLIC_INVITE_ORIGIN: "https://wedding-templates.example.workers.dev",
            CORS_ALLOWED_ORIGINS: "http://127.0.0.1:8787,https://wedding-templates.example.workers.dev",
            REAL_DELIVERY_ENABLED: "false",
            RATE_LIMIT_PUBLIC_PER_MINUTE: "60",
            BOOTSTRAP_ALLOW_MULTIPLE: "true",
          },
        },
      }),
    ],
    test: {
      include: ["tests/**/*.test.ts"],
      setupFiles: ["./tests/helpers/apply-migrations.ts"],
    },
  };
});
