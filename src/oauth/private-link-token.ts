// Added for crew-connect. See NOTICE.md.

/**
 * The signed form of a private link: dot-separated fields followed by an HMAC-SHA256 over them.
 */

const signaturePattern = /^[A-Za-z0-9_-]{43}$/;
/** A longer link is never read, so none may be made. */
export const maxPrivateLinkLength = 8_192;
const salt = "crew-connect private link";
const keys = new Map<string, Promise<CryptoKey>>();

/**
 * The signing key for one encryption key. The derivation is deliberately slow: whoever holds a link can test
 * guesses at the encryption key against its signature.
 */
function signingKey(encryptionKey: string): Promise<CryptoKey> {
  let key = keys.get(encryptionKey);
  if (!key) {
    key = deriveKey(encryptionKey);
    keys.set(encryptionKey, key);
  }
  return key;
}

async function deriveKey(encryptionKey: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(encryptionKey), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    // 100,000 is the most Cloudflare Workers allows.
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100_000 },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Join fields that contain no dot and append their signature. */
export async function signPrivateLink(encryptionKey: string, fields: readonly string[]): Promise<string> {
  const signed = fields.join(".");
  const signature = await crypto.subtle.sign("HMAC", await signingKey(encryptionKey), new TextEncoder().encode(signed));
  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

/** The fields of a link whose signature is ours, or undefined. Nothing is read from the link before that. */
export async function verifyPrivateLink(encryptionKey: string, link: string): Promise<string[] | undefined> {
  if (link.length > maxPrivateLinkLength) return undefined;
  const end = link.lastIndexOf(".");
  const signature = link.slice(end + 1);
  if (end < 0 || !signaturePattern.test(signature)) return undefined;
  const signed = link.slice(0, end);
  const valid = await crypto.subtle.verify(
    "HMAC",
    await signingKey(encryptionKey),
    Buffer.from(signature, "base64url"),
    new TextEncoder().encode(signed),
  );
  return valid ? signed.split(".") : undefined;
}
