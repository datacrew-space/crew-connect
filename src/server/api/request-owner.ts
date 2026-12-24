// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";
import type { Context } from "hono";

import { parseOwnerId } from "../../owner.ts";
import { isAdminRequest, readRuntimeGrant } from "./auth.ts";
import { HttpRequestError } from "./http-utils.ts";

/** Header through which an administrator names the one owner a request acts for. */
export const ownerHeader = "x-oo-connector-owner";

/**
 * The owner a request acts for, or undefined when its credential has none.
 *
 * A stored runtime token fixes the owner, and the header is never read for it. An
 * administrator names exactly one owner in the header. Every other credential (a JWT, the
 * static runtime token, or no credential where an admin token is configured) has no owner,
 * whatever headers it sends.
 */
export function readOptionalRequestOwner(context: Context): OwnerId | undefined {
  const grant = readRuntimeGrant(context);
  if (grant) return grant.owner;
  if (!isAdminRequest(context)) return undefined;
  const value = context.req.header(ownerHeader);
  return value === undefined ? undefined : readOwnerValue(value);
}

/** The owner a request acts for. Every route that touches owner records calls this before doing so. */
export function readRequestOwner(context: Context): OwnerId {
  const owner = readOptionalRequestOwner(context);
  if (owner !== undefined) return owner;
  if (isAdminRequest(context)) {
    throw new HttpRequestError("invalid_input", `The ${ownerHeader} header is required: name the owner to act for.`);
  }
  throw new HttpRequestError(
    "connection_owner_required",
    "This credential has no connection owner. Use a stored runtime token.",
    403,
  );
}

/** Validate an owner named by a caller that has already been authorized to name one. */
export function readOwnerValue(value: string | undefined): OwnerId {
  const owner = parseOwnerId(value);
  if (owner === undefined) {
    throw new HttpRequestError("invalid_input", `The ${ownerHeader} header must name one valid owner id.`);
  }
  return owner;
}
