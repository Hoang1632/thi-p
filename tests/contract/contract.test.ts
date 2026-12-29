import { describe, it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import invitationSchema from "../../src/contract/invitation.schema.json";
import demoFixture from "../../src/contract/demo-fixture.json";
import openapiSpec from "../../src/contract/openapi.v1.json";
import { validateAgainstJsonSchema } from "../helpers/json-schema-validator";

describe("Gate C0 — Contract v1, Fixtures & D1 Schema Foundation", () => {
  it("validates demoFixture.publicInvitationDto against invitation.schema.json", () => {
    const errors = validateAgainstJsonSchema(invitationSchema, demoFixture.publicInvitationDto);
    expect(errors).toEqual([]);
  });

  it("rejects leaked PII fields in public invitation schema", () => {
    const leakyPayload = {
      ...demoFixture.publicInvitationDto,
      guest: {
        ...demoFixture.publicInvitationDto.guest,
        contactPhone: "0900000001",
      },
    };
    const errors = validateAgainstJsonSchema(invitationSchema, leakyPayload);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("contactPhone");
  });

  it("declares OpenAPI 3.1 contract with required admin and public paths", () => {
    expect(openapiSpec.openapi).toBe("3.1.0");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/public/invitation/resolve");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/public/rsvp");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/public/wishes");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/admin/weddings");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/admin/weddings/{id}/publish");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/admin/weddings/{id}/import/preview");
    expect(openapiSpec.paths).toHaveProperty("/api/v1/admin/weddings/{id}/import/commit");
  });

  it("applies D1 initial migration cleanly with all 14 core tables", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' ORDER BY name",
    ).all<{ name: string }>();
    const tableNames = result.results.map((r) => r.name);
    const requiredTables = [
      "admin_sessions",
      "audit_events",
      "delivery_jobs",
      "guest_events",
      "guest_imports",
      "guests",
      "invitation_tokens",
      "media_assets",
      "publication_revisions",
      "rate_limit_buckets",
      "rsvps",
      "studio_users",
      "wedding_events",
      "wedding_members",
      "weddings",
      "wishes",
    ];
    for (const tbl of requiredTables) {
      expect(tableNames).toContain(tbl);
    }
  });

  it("responds healthy on /health with Cache-Control: no-store", async () => {
    const res = await exports.default.fetch("http://example.com/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json<{ status: string; service: string }>();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("wedding-core");
  });
});
