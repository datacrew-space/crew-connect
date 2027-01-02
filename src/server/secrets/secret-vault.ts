// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";
import type { ISecretCodec } from "./secret-codec-core.ts";
import type { SecretRecord } from "./secret-records.ts";

import { assertStoredFormat, SecretOpenError, unopenable } from "./secret-codec-core.ts";
import { secretContext, secretRecords } from "./secret-records.ts";

const ownerPrefix = "enc:owner:v1:";

/** Where each owner's data key is kept, encrypted with the service key. */
export interface IOwnerKeyStore {
  find(owner: OwnerId): Promise<string | undefined>;
  /** Saves the key unless the owner already has one, and returns the one that stays. */
  insert(owner: OwnerId, wrappedKey: string): Promise<string>;
}

/** Keys held in memory, for key rotation: it reads every key first and writes them back in one transaction. */
export class MemoryOwnerKeyStore implements IOwnerKeyStore {
  readonly keys: Map<string, string>;

  constructor(keys: Iterable<[string, string]> = []) {
    this.keys = new Map(keys);
  }

  async find(owner: OwnerId): Promise<string | undefined> {
    return this.keys.get(owner);
  }

  async insert(owner: OwnerId, wrappedKey: string): Promise<string> {
    const kept = this.keys.get(owner) ?? wrappedKey;
    this.keys.set(owner, kept);
    return kept;
  }
}

/**
 * What stores use to encrypt. A person's values are sealed with that person's own random key, which is stored only
 * wrapped by the service key; everything else is sealed with the service key. Both are bound to their record.
 * Without a service key nothing is encrypted and no owner keys are made.
 */
export class SecretVault {
  private readonly codec: ISecretCodec;
  private readonly keys: IOwnerKeyStore;

  constructor(codec: ISecretCodec, keys: IOwnerKeyStore) {
    this.codec = codec;
    this.keys = keys;
  }

  get encrypted(): boolean {
    return this.codec.encrypted;
  }

  seal(record: SecretRecord, plaintext: string): Promise<string> {
    return this.codec.encode(plaintext, secretContext(record));
  }

  open(record: SecretRecord, stored: string): Promise<string> {
    return this.codec.decode(stored, secretContext(record));
  }

  async sealFor(owner: OwnerId, record: SecretRecord, plaintext: string): Promise<string> {
    const context = secretContext(record, owner);
    if (!this.encrypted) return this.codec.encode(plaintext, context);
    const wrapped = (await this.keys.find(owner)) ?? (await this.keys.insert(owner, await this.newKey(owner)));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
      await this.unwrap(owner, wrapped),
      new TextEncoder().encode(plaintext),
    );
    return `${ownerPrefix}${base64Url(iv)}.${base64Url(new Uint8Array(encrypted))}`;
  }

  /** Never makes a key: once an owner's key is gone, what it sealed stays closed. */
  async openFor(owner: OwnerId, record: SecretRecord, stored: string): Promise<string> {
    const context = secretContext(record, owner);
    if (!this.encrypted) return this.codec.decode(stored, context);
    assertStoredFormat(stored, ownerPrefix);
    const [iv, encrypted] = stored.slice(ownerPrefix.length).split(".");
    if (!iv || !encrypted) throw new SecretOpenError("This stored value is malformed.");
    const wrapped = await this.keys.find(owner);
    if (wrapped === undefined) {
      throw new SecretOpenError("This stored value cannot be opened: its owner has no key.");
    }
    const key = await this.unwrap(owner, wrapped);
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: Buffer.from(iv, "base64url"), additionalData: new TextEncoder().encode(context) },
        key,
        Buffer.from(encrypted, "base64url"),
      );
      return new TextDecoder().decode(decrypted);
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      throw unopenable(error);
    }
  }

  private newKey(owner: OwnerId): Promise<string> {
    const key = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    return this.seal(secretRecords.ownerKey(owner), key);
  }

  private async unwrap(owner: OwnerId, wrappedKey: string): Promise<CryptoKey> {
    const key = await this.open(secretRecords.ownerKey(owner), wrappedKey);
    return crypto.subtle.importKey("raw", Buffer.from(key, "base64url"), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}
