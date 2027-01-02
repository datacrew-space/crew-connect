// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
export interface ISecretCodec {
  readonly encrypted: boolean;
  /** `context` names where the value is stored. Only `decode` with the same context opens it. */
  encode(plaintext: string, context: string): Promise<string>;
  decode(stored: string, context: string): Promise<string>;
}

/** A stored value that cannot be read. Messages never carry a key, a value or a ciphertext. */
export class SecretOpenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SecretOpenError";
  }
}

export function unopenable(cause: unknown): SecretOpenError {
  return new SecretOpenError(
    "This stored value cannot be opened: the key is wrong, or the value does not belong to this owner and record.",
    { cause },
  );
}

/** Refuses anything not written in the current format, such as a value that names no owner or record. */
export function assertStoredFormat(stored: string, prefix: string): void {
  if (stored.startsWith(prefix)) return;
  throw new SecretOpenError(
    "This stored value is not in the current encrypted format, which ties it to its owner and record, so it is " +
      "not read. Remove what an earlier version wrote with `npm run runtime:data -- reset --yes` and connect the " +
      "accounts again. Values written without a key are converted by `rotate-key` with " +
      "OOMOL_CONNECT_ENCRYPTION_KEY unset.",
  );
}

export class PlainTextSecretCodec implements ISecretCodec {
  readonly encrypted = false;

  async encode(plaintext: string): Promise<string> {
    return plaintext;
  }

  async decode(stored: string): Promise<string> {
    if (stored.startsWith("enc:")) {
      throw new SecretOpenError("This stored value is encrypted. Set OOMOL_CONNECT_ENCRYPTION_KEY to read it.");
    }
    return stored;
  }
}
