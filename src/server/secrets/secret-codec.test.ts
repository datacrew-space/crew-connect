// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ISecretCodec } from "./secret-codec-core.ts";

import { describe, expect, it } from "vitest";
import { AesGcmSecretCodec, PlainTextSecretCodec } from "./secret-codec.ts";

describe("secret codecs", () => {
  it("round-trips encrypted payloads without storing plaintext", async () => {
    const codec = new AesGcmSecretCodec("test-key");
    const stored = await codec.encode('{"apiKey":"secret-token"}', "record-1");

    expect(stored).toMatch(/^enc:v2:/);
    expect(stored).not.toContain("secret-token");
    await expect(codec.decode(stored, "record-1")).resolves.toBe('{"apiKey":"secret-token"}');
    await expect(codec.decode(stored, "record-2")).rejects.toThrow("cannot be opened");
    await expect(new AesGcmSecretCodec("other-key").decode(stored, "record-1")).rejects.toThrow("cannot be opened");
  });

  it("refuses a value in the earlier format, which names no record", async () => {
    const codec = new AesGcmSecretCodec("test-key");

    await expect(codec.decode("enc:v1:aXY.dGFn.Ym9keQ", "record-1")).rejects.toThrow("not in the current");
    await expect(codec.decode('{"apiKey":"plain"}', "record-1")).rejects.toThrow("not in the current");
    const plain: ISecretCodec = new PlainTextSecretCodec();
    await expect(plain.decode("enc:v1:aXY.dGFn.Ym9keQ", "record-1")).rejects.toThrow("OOMOL_CONNECT_ENCRYPTION_KEY");
  });

  it("keeps plaintext payloads readable for development mode", async () => {
    const codec: ISecretCodec = new PlainTextSecretCodec();

    await expect(codec.encode("value", "record-1")).resolves.toBe("value");
    await expect(codec.decode("value", "record-1")).resolves.toBe("value");
  });
});
