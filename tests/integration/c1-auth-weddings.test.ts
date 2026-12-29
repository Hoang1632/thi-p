import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

const BASE = "http://127.0.0.1:8787";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

async function bootstrapAndLogin(email: string, displayName: string, password: string) {
  const bRes = await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Bootstrap-Key": BOOTSTRAP_KEY,
    },
    body: JSON.stringify({ email, displayName, password, role: "studio_admin" }),
  });
  expect(bRes.status).toBe(201);

  const lRes = await exports.default.fetch(`${BASE}/api/v1/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(lRes.status).toBe(200);
  const data = await lRes.json<{ token: string; user: { id: string } }>();
  return data;
}

describe("Gate C1 — Auth, Tenant RBAC, Wedding CRUD & Revision Publish", () => {
  it("rejects unauthenticated admin access and invalid bootstrap key", async () => {
    const noAuth = await exports.default.fetch(`${BASE}/api/v1/admin/weddings`);
    expect(noAuth.status).toBe(401);

    const badKey = await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bootstrap-Key": "wrong" },
      body: JSON.stringify({
        email: "bad@example.com",
        displayName: "Bad",
        password: "Password123!",
      }),
    });
    expect(badKey.status).toBe(403);
  });

  it("enforces strict tenant isolation between Wedding A and Wedding B and publishes revisions", async () => {
    const studioA = await bootstrapAndLogin("studio-a@example.com", "Studio A", "PassA!1234");
    const studioB = await bootstrapAndLogin("studio-b@example.com", "Studio B", "PassB!1234");

    // Studio A creates Wedding A
    const createA = await exports.default.fetch(`${BASE}/api/v1/admin/weddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${studioA.token}`,
      },
      body: JSON.stringify({
        slug: "minh-anh-hoang-nam-c1",
        title: "Minh Anh & Hoàng Nam",
        brideName: "Nguyễn Minh Anh",
        groomName: "Trần Hoàng Nam",
        templateId: "ivory",
        templateVersion: "1",
        theme: { accent: "#922B3E" },
        draftContent: {
          brideParents: "Ông Hùng & Bà Lan",
          groomParents: "Ông Đức & Bà Hà",
        },
      }),
    });
    expect(createA.status).toBe(201);
    const { wedding: weddingA } = await createA.json<{ wedding: { id: string; status: string } }>();
    expect(weddingA.status).toBe("draft");

    // Studio B creates Wedding B
    const createB = await exports.default.fetch(`${BASE}/api/v1/admin/weddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${studioB.token}`,
      },
      body: JSON.stringify({
        slug: "lan-huong-quoc-anh-c1",
        title: "Lan Hương & Quốc Anh",
        brideName: "Lan Hương",
        groomName: "Quốc Anh",
      }),
    });
    expect(createB.status).toBe(201);
    const { wedding: weddingB } = await createB.json<{ wedding: { id: string } }>();

    // Tenant isolation: Studio A cannot view or patch Wedding B
    const crossGet = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${weddingB.id}`, {
      headers: { Authorization: `Bearer ${studioA.token}` },
    });
    expect(crossGet.status).toBe(403);

    const crossPatch = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${weddingB.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${studioA.token}`,
      },
      body: JSON.stringify({ title: "Hacked" }),
    });
    expect(crossPatch.status).toBe(403);

    // Studio A list only shows Wedding A
    const listA = await exports.default.fetch(`${BASE}/api/v1/admin/weddings`, {
      headers: { Authorization: `Bearer ${studioA.token}` },
    });
    const listAData = await listA.json<{ weddings: Array<{ id: string }> }>();
    expect(listAData.weddings.map((w) => w.id)).toContain(weddingA.id);
    expect(listAData.weddings.map((w) => w.id)).not.toContain(weddingB.id);

    // Cannot publish without at least 1 event
    const failPub = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingA.id}/publish`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${studioA.token}` },
      },
    );
    expect(failPub.status).toBe(400);

    // Add event & media
    const addEvt = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingA.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${studioA.token}`,
        },
        body: JSON.stringify({
          slug: "thanh-hon",
          side: "groom",
          title: "Lễ Thành Hôn",
          localDatetime: "2027-05-30T11:00:00",
          timezone: "Asia/Ho_Chi_Minh",
          venue: "Trung tâm Minh Họa",
          mapsUrl: "https://maps.google.com/?q=21.0333,105.8194",
          lunarDateDisplay: "25/04 Đinh Mùi",
        }),
      },
    );
    expect(addEvt.status).toBe(201);

    // Authenticated draft preview works before publish
    const previewRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingA.id}/preview`,
      {
        headers: { Authorization: `Bearer ${studioA.token}` },
      },
    );
    expect(previewRes.status).toBe(200);
    const previewData = await previewRes.json<{ weddingStatus: string }>();
    expect(previewData.weddingStatus).toBe("draft");

    // Publish Revision #1
    const pub1 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingA.id}/publish`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${studioA.token}` },
      },
    );
    expect(pub1.status).toBe(200);
    const pub1Data = await pub1.json<{ revision: { id: string; revisionNumber: number } }>();
    expect(pub1Data.revision.revisionNumber).toBe(1);

    // Update template version and publish Revision #2
    const patchRes = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${weddingA.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${studioA.token}`,
      },
      body: JSON.stringify({ templateId: "crimson", templateVersion: "2" }),
    });
    expect(patchRes.status).toBe(200);

    const pub2 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingA.id}/publish`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${studioA.token}` },
      },
    );
    expect(pub2.status).toBe(200);
    const pub2Data = await pub2.json<{
      revision: { revisionNumber: number; templateId: string; templateVersion: string };
    }>();
    expect(pub2Data.revision.revisionNumber).toBe(2);
    expect(pub2Data.revision.templateId).toBe("crimson");
    expect(pub2Data.revision.templateVersion).toBe("2");

    // Logout revokes bearer token
    const logoutRes = await exports.default.fetch(`${BASE}/api/v1/admin/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${studioA.token}` },
    });
    expect(logoutRes.status).toBe(200);

    const afterLogout = await exports.default.fetch(`${BASE}/api/v1/admin/auth/me`, {
      headers: { Authorization: `Bearer ${studioA.token}` },
    });
    expect(afterLogout.status).toBe(401);
  });
});
