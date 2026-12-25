// Added for crew-connect. See NOTICE.md.

/**
 * The signed form of a private link: dot-separated fields followed by an HMAC-SHA256 over them.
 */

const signaturePattern = /^[A-Za-z0-9_-]{43}$/;
/** A longer link is never read, so none may be made. */
export const maxPrivateLinkLength = 8_192;
const linkLabel = "crew-connect private link";
/** The label of the proof a finished Slack sign-in gives, so that neither can pass for the other. */
export const slackProofLabel = "crew-connect slack proof";
const keys = new Map<string, Promise<CryptoKey>>();

/**
 * The signing key for one encryption key. The derivation is deliberately slow: whoever holds a link can test
 * guesses at the encryption key against its signature.
 */
function signingKey(encryptionKey: string, label: string): Promise<CryptoKey> {
  const cached = JSON.stringify([label, encryptionKey]);
  let key = keys.get(cached);
  if (!key) {
    key = deriveKey(encryptionKey, label);
    keys.set(cached, key);
  }
  return key;
}

async function deriveKey(encryptionKey: string, label: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(encryptionKey), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    // 100,000 is the most Cloudflare Workers allows.
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(label), iterations: 100_000 },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Join fields that contain no dot and append their signature. */
export async function signPrivateLink(
  encryptionKey: string,
  fields: readonly string[],
  label: string = linkLabel,
): Promise<string> {
  const signed = fields.join(".");
  const key = await signingKey(encryptionKey, label);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

/** The fields of a link whose signature is ours, or undefined. Nothing is read from the link before that. */
export async function verifyPrivateLink(
  encryptionKey: string,
  link: string,
  label: string = linkLabel,
): Promise<string[] | undefined> {
  if (link.length > maxPrivateLinkLength) return undefined;
  const end = link.lastIndexOf(".");
  const signature = link.slice(end + 1);
  if (end < 0 || !signaturePattern.test(signature)) return undefined;
  const signed = link.slice(0, end);
  const valid = await crypto.subtle.verify(
    "HMAC",
    await signingKey(encryptionKey, label),
    Buffer.from(signature, "base64url"),
    new TextEncoder().encode(signed),
  );
  return valid ? signed.split(".") : undefined;
}
