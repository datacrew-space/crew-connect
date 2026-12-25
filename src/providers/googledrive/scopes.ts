// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
export const googleDriveReadonlyScope = "https://www.googleapis.com/auth/drive.readonly";
export const googleDriveMetadataReadonlyScope = "https://www.googleapis.com/auth/drive.metadata.readonly";
export const googleDriveFullScope = "https://www.googleapis.com/auth/drive";

export const googledriveReadScopes: string[] = [googleDriveReadonlyScope, googleDriveMetadataReadonlyScope];
export const googledriveWriteScopes: string[] = [googleDriveFullScope];

/** Per-file access: only files the app created or the user opened with it. */
export const googleDriveFileScope = "https://www.googleapis.com/auth/drive.file";

/** Narrow grants, requested only by name. Not part of the service-account or proxy mint list. */
export const googledriveOptionalScopes: string[] = [googleDriveFileScope];

export const googledriveOAuthScopes: string[] = [
  googleDriveReadonlyScope,
  googleDriveMetadataReadonlyScope,
  googleDriveFullScope,
];
