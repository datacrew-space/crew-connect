// Added for crew-connect. See NOTICE.md.
/** A call into a route group that is disabled, and therefore has no MongoDB implementation. */
export class MongoUnsupportedStorageError extends Error {
  constructor(operation: string) {
    super(`MongoDB storage does not implement ${operation}. Triggers, SaaS and Marketplace are disabled.`);
    this.name = "MongoUnsupportedStorageError";
  }
}

/** A store whose every method refuses, so nothing is mistaken for an empty result. */
export function refusingStore<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get: (_target, property) =>
      typeof property !== "string" || property === "then"
        ? undefined
        : () => Promise.reject(new MongoUnsupportedStorageError(`${name}.${property}`)),
  });
}
