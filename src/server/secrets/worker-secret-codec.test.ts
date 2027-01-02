// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import { describe, expect, it } from "vitest";
import { createWorkerSecretCodec } from "./worker-secret-codec.ts";

describe("worker secret codecs", () => {
  it("round-trips encrypted payloads with a worker-specific prefix", async () => {
    const codec = await createWorkerSecretCodec("test-key");
    const stored = await codec.encode("secret", "record-1");

    expect(stored).toMatch(/^enc:worker:v2:/);
    expect(stored).not.toContain("secret");
    await expect(codec.decode(stored, "record-1")).resolves.toBe("secret");
    await expect(codec.decode(stored, "record-2")).rejects.toThrow("cannot be opened");
    await expect(codec.decode("enc:worker:v1:aXY.Ym9keQ", "record-1")).rejects.toThrow("not in the current");
  });

  it("keeps plaintext payloads readable when encryption is disabled", async () => {
    const codec = await createWorkerSecretCodec(undefined);

    await expect(codec.encode("value", "record-1")).resolves.toBe("value");
    await expect(codec.decode("value", "record-1")).resolves.toBe("value");
  });
});
