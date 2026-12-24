// Added for crew-connect. See NOTICE.md.
/**
 * The opaque, permanent id that owns connections, sign-ins, runtime tokens, run records and idempotency records.
 * Every lookup of those takes one, so a call site that forgets it does not compile.
 */
export type OwnerId = string & { readonly __brand: "OwnerId" };

/**
 * Letters, digits, `.`, `_`, `:` and `-`, up to 128 characters. No `@`, whitespace or commas, so an email
 * address or a list of ids cannot be used by mistake. Values are compared byte for byte: no trimming, no case folding.
 */
export const ownerIdMaxLength = 128;
export const ownerIdPattern: RegExp = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function parseOwnerId(value: unknown): OwnerId | undefined {
  return typeof value === "string" && ownerIdPattern.test(value) ? (value as OwnerId) : undefined;
}

/** The reserved owner that holds every record written before records had owners. */
export const migratedOwnerId: OwnerId = "local-admin" as OwnerId;
