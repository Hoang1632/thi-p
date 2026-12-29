import { describe, it, expect } from "vitest";
import {
  decryptToken,
  encryptToken,
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  timingSafeEqualStrings,
  verifyPassword,
} from "../../src/security/tokens";
import {
  escapeCsvCell,
  isSafeHttpUrl,
  sanitizePlainText,
} from "../../src/security/validation";

describe("Unit — Security & Cryptography", () => {
  it("generates opaque tokens with >=128 bits entropy and unique values", () => {
    const t1 = generateOpaqueToken(24);
    const t2 = generateOpaqueToken(24);
    expect(t1.length).toBeGreaterThanOrEqual(32);
    expect(t1).not.toBe(t2);
    expect(() => generateOpaqueToken(8)).toThrow();
  });

  it("hashes and verifies passwords with PBKDF2-SHA256", async () => {
    const hash = await hashPassword("StrongPass!2026");
    expect(hash.startsWith("pbkdf2$100000$")).toBe(true);
    expect(await verifyPassword("StrongPass!2026", hash)).toBe(true);
    expect(await verifyPassword("WrongPass", hash)).toBe(false);
  });

  it("encrypts and decrypts guest tokens using AES-256-GCM", async () => {
    const raw = generateOpaqueToken(24);
    const secret = "test-encryption-secret-key-32-bytes";
    const { ciphertext, iv } = await encryptToken(raw, secret);
    expect(ciphertext).not.toContain(raw);
    const recovered = await decryptToken(ciphertext, iv, secret);
    expect(recovered).toBe(raw);
    const hash = await sha256Hex(raw);
    expect(hash).toHaveLength(64);
  });

  it("compares strings in constant time", async () => {
    expect(await timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(await timingSafeEqualStrings("abc", "abd")).toBe(false);
    expect(await timingSafeEqualStrings("abc", "abcd")).toBe(false);
  });

  it("strips XSS/HTML payloads and blocks unsafe URLs", () => {
    expect(sanitizePlainText('Chúc mừng! <script>alert("xss")</script><b>Đẹp</b>')).toBe(
      "Chúc mừng! Đẹp",
    );
    expect(isSafeHttpUrl("https://maps.google.com/?q=1,2")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,<script>1</script>")).toBe(false);
  });

  it("neutralizes CSV formula injection", () => {
    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvCell("+1+2")).toBe("'+1+2");
    expect(escapeCsvCell("Normal, Name")).toBe('"Normal, Name"');
  });
});
