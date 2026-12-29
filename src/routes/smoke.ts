import { Hono } from "hono";
import type { AppEnv } from "../worker";
import openapiSpec from "../contract/openapi.v1.json";
import invitationSchema from "../contract/invitation.schema.json";
import demoFixture from "../contract/demo-fixture.json";
import smokeHtml from "../../smoke/index.html";

export function createSmokeAndContractRoutes() {
  const router = new Hono<AppEnv>();

  router.get("/smoke", (c) => {
    return c.html(smokeHtml, 200);
  });

  router.get("/api/v1/contract/openapi.json", (c) => {
    return c.json(openapiSpec, 200);
  });

  router.get("/api/v1/contract/invitation.schema.json", (c) => {
    return c.json(invitationSchema, 200);
  });

  router.get("/api/v1/contract/demo-fixture.json", (c) => {
    return c.json(demoFixture, 200);
  });

  return router;
}
