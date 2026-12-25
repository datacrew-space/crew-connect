import type { IOAuthClientConfigStore, OAuthClientConfig } from "../oauth/oauth-client-config-service.ts";

import { describe, expect, it } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { OAuthClientConfigService } from "../oauth/oauth-client-config-service.ts";
import { provider as gmail } from "./gmail/definition.ts";
import { provider as googlecalendar } from "./googlecalendar/definition.ts";
import { provider as googledocs } from "./googledocs/definition.ts";
import { provider as googledrive } from "./googledrive/definition.ts";
import { provider as youtube } from "./youtube/definition.ts";

const driveFile = "https://www.googleapis.com/auth/drive.file";
const driveReadonly = "https://www.googleapis.com/auth/drive.readonly";
const driveMetadata = "https://www.googleapis.com/auth/drive.metadata.readonly";
const driveFull = "https://www.googleapis.com/auth/drive";
const youtubeUpload = "https://www.googleapis.com/auth/youtube.upload";
const youtubeReadonly = "https://www.googleapis.com/auth/youtube.readonly";
const youtubeFull = "https://www.googleapis.com/auth/youtube.force-ssl";

const providers = [gmail, googlecalendar, googledocs, googledrive, youtube];

function configService(): OAuthClientConfigService {
  const configs = new Map<string, OAuthClientConfig>();
  const store: IOAuthClientConfigStore = {
    get: async (service) => configs.get(service),
    set: async (config) => void configs.set(config.service, config),
    delete: async (service) => void configs.delete(service),
    list: async () => [...configs.values()],
  };
  return new OAuthClientConfigService({
    catalog: createCatalogStore(providers),
    origin: "http://localhost:3000",
    store,
  });
}

function action(id: string) {
  const found = providers.flatMap((provider) => provider.actions).find((candidate) => candidate.id === id);
  if (!found) throw new Error(`unknown action ${id}`);
  return found;
}

describe("narrow Google scopes", () => {
  it.each([
    ["googledrive", driveFile],
    ["youtube", youtubeUpload],
  ])("lets %s ask for %s alone", (service, scope) => {
    const clientConfigs = configService();
    const config = clientConfigs.normalizeConfig(service, {
      clientId: "client-id",
      clientSecret: "client-secret",
      requestedScopes: [scope],
    });

    expect(clientConfigs.getEffectiveScopes(service, config)).toEqual([scope]);
  });

  it.each([
    ["googledrive", [driveReadonly, driveMetadata, driveFull]],
    ["youtube", [youtubeReadonly, youtubeFull, "openid", "email", "profile"]],
  ])("leaves the default %s scopes as they were", (service, scopes) => {
    const clientConfigs = configService();
    const config = clientConfigs.normalizeConfig(service, { clientId: "client-id", clientSecret: "client-secret" });

    expect(clientConfigs.getEffectiveScopes(service, config)).toEqual(scopes);
  });

  it.each([
    ["googledrive.files.create", [driveFull], [[driveFile]]],
    ["googledrive.files.get", [driveReadonly, driveMetadata], [[driveFile], [driveReadonly], [driveFull]]],
    ["youtube.upload_video_from_url", [youtubeFull], [[youtubeUpload]]],
    ["youtube.set_thumbnail_from_url", [youtubeFull], [[youtubeUpload]]],
    ["youtube.search", [youtubeReadonly], [[youtubeFull]]],
    [
      "gmail.send_email",
      ["https://www.googleapis.com/auth/gmail.send"],
      [["https://www.googleapis.com/auth/gmail.compose"], ["https://www.googleapis.com/auth/gmail.modify"]],
    ],
    [
      "googlecalendar.list_calendars",
      ["https://www.googleapis.com/auth/calendar.readonly"],
      [["https://www.googleapis.com/auth/calendar.calendarlist.readonly"]],
    ],
    [
      "googledocs.get_document_plaintext",
      ["https://www.googleapis.com/auth/documents.readonly", driveFile],
      [["https://www.googleapis.com/auth/documents.readonly"], [driveFile]],
    ],
  ])("%s says which other scopes are enough", (id, requiredScopes, alternativeScopes) => {
    expect(action(id).requiredScopes).toEqual(requiredScopes);
    expect(action(id).alternativeScopes).toEqual(alternativeScopes);
  });

  it.each(["googledrive.drives.create", "googledrive.files.emptyTrash"])("does not offer drive.file for %s", (id) => {
    expect(action(id).alternativeScopes).toBeUndefined();
  });
});
