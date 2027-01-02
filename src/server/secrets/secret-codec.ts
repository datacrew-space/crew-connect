// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ISecretCodec } from "./secret-codec-core.ts";

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { assertStoredFormat, PlainTextSecretCodec, unopenable } from "./secret-codec-core.ts";

export type { ISecretCodec } from "./secret-codec-core.ts";
export { PlainTextSecretCodec } from "./secret-codec-core.ts";

const encryptedPrefix = "enc:v2:";
const keySalt = "oomol-connect-local-secret-store-v1";

export class AesGcmSecretCodec implements ISecretCodec {
  readonly encrypted = true;
  private readonly key: Buffer;

  constructor(passphrase: string) {
    if (!passphrase.trim()) {
      throw new Error("Encryption key must not be empty.");
    }
    this.key = scryptSync(passphrase, keySalt, 32);
  }

  async encode(plaintext: string, context: string): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      encryptedPrefix,
      iv.toString("base64url"),
      ".",
      tag.toString("base64url"),
      ".",
      encrypted.toString("base64url"),
    ].join("");
  }

  async decode(stored: string, context: string): Promise<string> {
    assertStoredFormat(stored, encryptedPrefix);

    const [ivText, tagText, encryptedText] = stored.slice(encryptedPrefix.length).split(".");
    if (!ivText || !tagText || !encryptedText) {
      throw new Error("Encrypted local secret payload is malformed.");
    }

    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(ivText, "base64url"), {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(tagText, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(encryptedText, "base64url")), decipher.final()]).toString(
        "utf8",
      );
    } catch (error) {
      throw unopenable(error);
    }
  }
}

export function createSecretCodec(encryptionKey: string | undefined): ISecretCodec {
  return encryptionKey ? new AesGcmSecretCodec(encryptionKey) : new PlainTextSecretCodec();
}
