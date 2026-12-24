// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";
import type { RequestStatement } from "./connection-request-store.ts";

/** SQL predicate for the one durable retirement fence shared by OAuth publication paths. */
export function retirementMatches(
  owner: OwnerId,
  service: string,
  connectionName: string,
  generation: string,
): RequestStatement {
  return {
    sql: "exists (select 1 from connection_retirements where owner = ? and service = ? and connection_name = ? and generation = ?)",
    values: [owner, service, connectionName, generation],
  };
}

/** Keeps retirement and publication in the same lock order, including on PostgreSQL. */
export function lockRetirement(
  owner: OwnerId,
  service: string,
  connectionName: string,
  generation: string,
): RequestStatement {
  return {
    sql: "update connection_retirements set generation = generation where owner = ? and service = ? and connection_name = ? and generation = ? returning generation",
    values: [owner, service, connectionName, generation],
  };
}

/** A retired name's row is never removed, including when no credential was ever published. */
export function initializeRetirement(
  owner: OwnerId,
  service: string,
  connectionName: string,
  generation: string,
): RequestStatement {
  return {
    sql: "insert into connection_retirements (owner, service, connection_name, generation) values (?, ?, ?, ?) on conflict do nothing",
    values: [owner, service, connectionName, generation],
  };
}
