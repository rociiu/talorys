import { AppError } from "../api/errors";

const VERSION = "v1";
const encoder = new TextEncoder();

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * Encrypts recoverable event source secrets (e.g. GitHub webhook signing secrets) at rest with
 * AES-256-GCM. The key is derived via HKDF-SHA256 from the dedicated EVENT_CREDENTIAL_KEY Worker
 * secret, and the source id is bound as associated data so ciphertext cannot be transplanted across rows.
 */
export class EventCredentials {
  private key: Promise<CryptoKey> | null = null;

  constructor(private readonly secret: string | undefined) {}

  get available(): boolean {
    return typeof this.secret === "string" && this.secret.length >= 32;
  }

  assertAvailable(): void {
    if (!this.available) {
      throw new AppError(
        "NOT_CONFIGURED",
        "Event signing-secret storage isn't configured on this deployment. Run `npx create-talorys update` to add the EVENT_CREDENTIAL_KEY secret.",
      );
    }
  }

  private cryptoKey(): Promise<CryptoKey> {
    this.assertAvailable();
    this.key ??= crypto.subtle
      .importKey("raw", encoder.encode(this.secret), "HKDF", false, ["deriveKey"])
      .then((base) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: encoder.encode("talorys-events"), info: encoder.encode("credentials-v1") },
          base,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      );
    return this.key;
  }

  async encrypt(sourceId: string, plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(sourceId) },
      await this.cryptoKey(),
      encoder.encode(plaintext),
    );
    return `${VERSION}.${b64url(iv)}.${b64url(new Uint8Array(sealed))}`;
  }

  async decrypt(sourceId: string, stored: string): Promise<string | null> {
    const [version, iv, sealed] = stored.split(".");
    if (version !== VERSION || !iv || !sealed || !this.available) return null;
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromB64url(iv), additionalData: encoder.encode(sourceId) },
        await this.cryptoKey(),
        fromB64url(sealed),
      );
      return new TextDecoder().decode(plain);
    } catch {
      return null;
    }
  }
}
