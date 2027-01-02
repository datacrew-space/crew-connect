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
| Send mail only                         | `gmail.send`, identity                            | Sensitive              |
| Read mail                              | `gmail.readonly`                                  | Restricted             |
| Change and label mail                  | `gmail.modify`, `gmail.labels`                    | Check                  |
| Read calendars, write events           | `calendar.readonly`, `calendar.events`, identity  | Check                  |
| Read and write documents               | `documents`, `drive.file`, identity               | `documents`: sensitive |
| Read and write spreadsheets            | `spreadsheets`, `drive`, identity                 | `spreadsheets`: check  |
| Read and write presentations           | `presentations`, `drive`, identity                | `presentations`: check |
| Read and write tasks                   | `tasks`, identity                                 | Check                  |
| Upload videos only                     | `youtube.upload`                                  | Check                  |
| Read and manage a YouTube channel      | `youtube.readonly`, `youtube.force-ssl`, identity | Check                  |

"Identity" is `openid email profile`: Calendar, Docs, Sheets, Slides, Tasks and YouTube read the account's name with
it when connecting. Drive does not need it. Gmail needs it only for a connection that cannot read the mailbox, such as
send only. An upload-only YouTube connection is made without `youtube.readonly`, and its channel then shows as unknown.

Classes come from Google's [Gmail scope list](https://developers.google.com/workspace/gmail/api/auth/scopes) and
[Drive scope guide](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

### Gmail send only

A `gmail.send` grant cannot read the mailbox profile. With identity the address comes from Google's userinfo endpoint;
without it the connection shows as "Gmail (address unknown)" and cannot be given more scopes later.

### Drive with `drive.file` only

The app sees only the files it created or that the person opened with it. `drive.file` is enough for the account check
at connect (`about.get`) and for `files.create`, `files.export` and `files.update`, and Google converts uploaded
Markdown into a Google Doc. To create a formatted Google Doc from
Markdown, send a multipart upload through the Drive proxy (`POST /v1/proxy/googledrive`, endpoint
`/upload/drive/v3/files`, `uploadType=multipart`), with `mimeType` `application/vnd.google-apps.document` in the
metadata part and `text/markdown` as the media part's type. The `googledrive.files.create` action takes a single
`mimeType` for both and cannot express this. Each action's `alternativeScopes` says whether `drive.file` is enough.

## Adding scopes later

Send a new private link with the same connection name, naming the scopes to add. The link also asks for every scope
this connection was already granted, and the page shows them all. Other connections of the same Google account add
nothing. The connection and its app approvals stay as they are, and no approval covers a new action.

The new consent is refused, and the stored connection left unchanged, when:

- it is for another Google account;
- it is for another YouTube channel, also of the same account;
- Google never named the account or channel of the stored connection (send-only Gmail without identity, upload-only
  YouTube). Disconnect it and connect again.

The same rules hold for every way of reconnecting a Google connection, including the administrator's. If Google sends no
new refresh token, the stored one is kept; not confirmed: that it covers the added scopes. To remove a scope, disconnect
and connect again.

## When a scope is missing

Actions and the proxy answer HTTP 403 with the error code `insufficient_scope`. The connection stays usable; connect
again with the scope added.

Google can also answer 401 for a missing permission. The token is then refreshed once; if the new one is refused too,
the error is `authorization_failed`, says the permission may be missing, and the connection stays usable.

## Limits

- Publishing status "Testing": up to 100 test users, and an authorization expires 7 days after consent
  ([audience settings](https://support.google.com/cloud/answer/15549945)). The refresh token does not expire that way
  when only name, email and profile scopes are requested.
- Refresh tokens are limited to 100 per Google account for each client ID; the oldest stops working without notice.
  One that is unused for six months expires
  ([OAuth 2.0](https://developers.google.com/identity/protocols/oauth2)).
- Removing one grant at Google is reported to remove every scope the account gave that Google Cloud project, so other
  connections of the same account may need a reconnect too.
- Sensitive and restricted scopes need Google's verification
  ([verification](https://support.google.com/cloud/answer/13464321)).
- Restricted scopes also need a security assessment every year
  ([security assessment](https://support.google.com/cloud/answer/13465431)).
- An "Internal" app works only for accounts of one Google Workspace organization
  ([audience settings](https://support.google.com/cloud/answer/15549945)).
