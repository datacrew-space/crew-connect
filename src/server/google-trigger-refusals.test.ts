// Added for crew-connect. See NOTICE.md.
import type { ProviderDefinition } from "../core/types.ts";
import type { JsonValue } from "../triggers/common/types.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { ConnectionService } from "../connection-service.ts";
import { ActionPolicyService } from "../core/action-policy.ts";
import { migratedOwnerId } from "../owner.ts";
import { provider as gmail } from "../providers/gmail/definition.ts";
import { provider as calendar } from "../providers/googlecalendar/definition.ts";
import { provider as drive } from "../providers/googledrive/definition.ts";
import { provider as sheets } from "../providers/googlesheets/definition.ts";
import { ProviderLoader } from "../providers/provider-loader.ts";
import { TriggerRunner } from "../triggers/trigger-runner.ts";
import { SqliteRuntimeDatabase } from "./storage/sqlite/runtime-store.ts";

const providers: ProviderDefinition[] = [gmail, calendar, drive, sheets];
const scopes = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
];
let database: SqliteRuntimeDatabase;

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

async function read(service: string, triggerId: string, config: Record<string, JsonValue>, checkpoint: JsonValue) {
  database = new SqliteRuntimeDatabase(":memory:");
  const connection = await database.connectionStore.set(migratedOwnerId, service, "work", {
    authType: "oauth2",
    accessToken: "google-token",
    tokenType: "Bearer",
    profile: { accountId: "account", displayName: "account", grantedScopes: scopes },
    metadata: { providerAccountVerified: true },
  });
  const catalog = createCatalogStore(providers);
  const providerLoader = new ProviderLoader({
    gmail: () => import("../providers/gmail/executors.ts"),
    googlecalendar: () => import("../providers/googlecalendar/executors.ts"),
    googledrive: () => import("../providers/googledrive/executors.ts"),
    googlesheets: () => import("../providers/googlesheets/executors.ts"),
  });
  const runner = new TriggerRunner({
    catalog,
    providerLoader,
    connections: new ConnectionService({ catalog, providerLoader, store: database.connectionStore }),
    store: database.triggerStore,
  });
  const definitions = await providerLoader.loadTriggerDefinitions(service);
  const inputs = definitions.find((definition) => definition.snapshot.key === triggerId)!.snapshot.configInputs;
  const defaults = inputs.flatMap((input) => ("value" in input ? [[input.handle, input.value]] : []));
  return runner.run({
    owner: migratedOwnerId,
    service,
    triggerId,
    connectionId: connection.id,
    policy: new ActionPolicyService().createSnapshot(),
    signal: new AbortController().signal,
    request: { operation: "read", config: { ...Object.fromEntries(defaults), ...config }, checkpoint },
  });
}

describe("Google Triggers on a grant that lacks a scope", () => {
  it.each([
    ["gmail", "gmail.on_message_received", {}, null],
    ["googlecalendar", "googlecalendar.on_event_changed", { calendarId: "primary" }, null],
    [
      "googledrive",
      "googledrive.on_file_change",
      { changeType: "created", folderId: "folder" },
      { since: "2026-01-01T00:00:00.000Z", changeType: "created" },
    ],
    ["googledrive", "googledrive.watch_changes", {}, { pageToken: "1" }],
    ["googlesheets", "googlesheets.on_row_added", { spreadsheetId: "sheet-id", sheet: "Sheet1" }, null],
  ] as const)("reports %s %s as a connection that cannot be used", async (service, triggerId, config, checkpoint) => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          error: {
            code: 403,
            message: "Request had insufficient authentication scopes.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
          },
        },
        { status: 403 },
      ),
    );
    vi.stubGlobal("fetch", fetcher);

    await expect(read(service, triggerId, config, checkpoint)).rejects.toMatchObject({
      code: "trigger_connection_error",
    });
    expect(fetcher).toHaveBeenCalled();
  });
});
