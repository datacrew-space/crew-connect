# The Google OAuth app for an install

Each install creates its own OAuth client in the Google Cloud console and saves it for the Google providers it uses.

## Set up

1. Turn on the API of each provider you use: Gmail API, Google Calendar API, Google Drive API, Google Docs API,
   Google Sheets API, Google Slides API, Google Tasks API, YouTube Data API v3. A refusal because an API is off is an
   ordinary `authorization_failed`, not a scope error.
2. Create an OAuth client of type "Web application" and register `<your public origin>/oauth/callback` as a redirect
   URI ([Google's web server guide](https://developers.google.com/identity/protocols/oauth2/web-server)).
3. Save the client for the provider. To ask for less than the default scopes, set `requestedScopes`.

## Scopes per use

Scope names below omit the `https://www.googleapis.com/auth/` prefix. "Check" means the class is not confirmed here:
check in the Google Cloud console, which shows the class of every scope you add.

| Use                                    | Request                                           | Google's class         |
| -------------------------------------- | ------------------------------------------------- | ---------------------- |
| Create Drive files and work with those | `drive.file`                                      | Non-sensitive          |
| Read all of Drive                      | `drive.readonly`                                  | Restricted             |
| Manage all of Drive                    | `drive`                                           | Restricted             |
| Send mail only                         | `gmail.send`                                      | Sensitive              |
| Read mail                              | `gmail.readonly`                                  | Restricted             |
| Change and label mail                  | `gmail.modify`, `gmail.labels`                    | Check                  |
| Read calendars, write events           | `calendar.readonly`, `calendar.events`, identity  | Check                  |
| Read and write documents               | `documents`, `drive.file`, identity               | `documents`: check     |
| Read and write spreadsheets            | `spreadsheets`, `drive`, identity                 | `spreadsheets`: check  |
| Read and write presentations           | `presentations`, `drive`, identity                | `presentations`: check |
| Read and write tasks                   | `tasks`, identity                                 | Check                  |
| Upload videos only                     | `youtube.upload`                                  | Check                  |
| Read and manage a YouTube channel      | `youtube.readonly`, `youtube.force-ssl`, identity | Check                  |

"Identity" is `openid email profile`: Calendar, Docs, Sheets, Slides, Tasks and YouTube read the account's name with
it when connecting. Drive and Gmail do not need it. An upload-only YouTube connection is made without it, and its
channel then shows as unknown.

Classes come from Google's [Gmail scope list](https://developers.google.com/workspace/gmail/api/auth/scopes) and
[Drive scope guide](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

### Gmail send only

Not confirmed: a `gmail.send` grant cannot read the mailbox profile. When Google refuses it, the connection shows as "Gmail (address unknown)".

### Drive with `drive.file` only

The app sees only the files it created or that the person opened with it. Not confirmed: `drive.file` alone is enough
for the account check at connect, which actions accept it, and that Google converts Markdown into a formatted document
on upload. To create a formatted Google Doc from
Markdown, send a multipart upload through the Drive proxy (`POST /v1/proxy/googledrive`, endpoint
`/upload/drive/v3/files`, `uploadType=multipart`), with `mimeType` `application/vnd.google-apps.document` in the
metadata part and `text/markdown` as the media part's type. The `googledrive.files.create` action takes a single
`mimeType` for both and cannot express this. Each action's `alternativeScopes` says whether `drive.file` is enough.

## When a scope is missing

Actions and the proxy answer HTTP 403 with the error code `insufficient_scope`. The connection stays usable; connect
again with the scope added.

Google can also answer 401 for a missing permission. The token is then refreshed once; if the new one is refused too,
the error is `authorization_failed`, says the permission may be missing, and the connection stays usable.

## Limits

- Publishing status "Testing": up to 100 test users, and an authorization expires 7 days after consent
  ([audience settings](https://support.google.com/cloud/answer/15549945)).
- Sensitive and restricted scopes need Google's verification
  ([verification](https://support.google.com/cloud/answer/13464321)).
- Restricted scopes also need a security assessment every year
  ([security assessment](https://support.google.com/cloud/answer/13465431)).
- An "Internal" app works only for accounts of one Google Workspace organization
  ([audience settings](https://support.google.com/cloud/answer/15549945)).
