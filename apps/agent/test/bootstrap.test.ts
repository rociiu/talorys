import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

describe("backend during installation", () => {
  it.each([
    {},
    { OWNER_PASSWORD: "valid-Owner-password-123" },
    { SESSION_SECRET: "x".repeat(32) },
    { SESSION_SECRET: "short", OWNER_PASSWORD: "valid-Owner-password-123" },
    { SESSION_SECRET: "x".repeat(32), OWNER_PASSWORD_HASH: "invalid", OWNER_PASSWORD: "weak" },
  ])("rejects incomplete configuration before touching storage (case %#)", async (secrets) => {
    const env: Env = { ...secrets, get TalorysAgent(): never { throw new Error("Unexpected Durable Object access"); } };
    for (const path of ["/api/health", "/api/auth/session"]) {
      const response = await worker.fetch(new Request(`https://example.org${path}`), env);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as { error: { code: string; message?: string } };
      expect(body.error.code).toBe("NOT_CONFIGURED");
      expect(body.error.message).toBeTruthy();
    }
  });
});

it("accepts both standalone plaintext and installer hash configuration before storage lookup", async () => {
  for (const secrets of [{ OWNER_PASSWORD: "valid-Owner-password-123" }, { OWNER_PASSWORD_HASH: "pbkdf2-sha256$100000$YWJj$ZGVm" }]) {
    const env: Env = { ...secrets, SESSION_SECRET: "s".repeat(32), get TalorysAgent(): never { throw new Error("Reached configured storage"); } };
    await expect(worker.fetch(new Request("https://example.org/api/auth/session"), env)).rejects.toThrow("Reached configured storage");
  }
});
