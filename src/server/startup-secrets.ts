/** The secrets every deployment that serves requests must be given. */
export interface StartupSecrets {
  OOMOL_CONNECT_ADMIN_TOKEN?: string;
  OOMOL_CONNECT_ENCRYPTION_KEY?: string;
}

/** A required secret is unset, empty or whitespace only. The message names the variables and never a value. */
export class MissingStartupSecretError extends Error {
  constructor(variables: readonly string[]) {
    super(`Refusing to start: set ${variables.join(" and ")} to a non-empty value.`);
    this.name = "MissingStartupSecretError";
  }
}

/** Fail closed: without these the admin API is open and stored credentials are plain text. */
export function assertStartupSecrets(secrets: StartupSecrets): void {
  const names = ["OOMOL_CONNECT_ADMIN_TOKEN", "OOMOL_CONNECT_ENCRYPTION_KEY"] as const;
  const missing = names.filter((name) => !secrets[name]?.trim());
  if (missing.length > 0) {
    throw new MissingStartupSecretError(missing);
  }
}
