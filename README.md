# crew-connect

Per-user connections to third-party accounts, for agents and apps that act on a person's behalf.

**Status: early fork, not usable yet.** This repo starts as a copy of
[oomol-lab/open-connector](https://github.com/oomol-lab/open-connector) at tag **v1.9.4**
(commit `d89dc9f24f5a057bb500272d7dbf333837c77c68`), which is licensed under Apache-2.0.

## What changes from upstream

- Every connection belongs to one owner, and one owner's connections are invisible to others.
- A Mongo storage layer, with SQLite kept for tests and installs without Mongo.
- Approval per app, withdrawable, and unattended use only when a person opts in.
- Marketplace, SaaS, triggers and the console UI are removed.

The design is in the
[connections service spec](https://github.com/jaewilson07/personal-home/pull/1133) (draft, not yet merged).

## Licence and attribution

Code is Apache-2.0 (see `LICENSE.txt` and `NOTICE.md`, kept from upstream). Changed files are marked as changed.
This project is not affiliated with or endorsed by OOMOL. Upstream's README is kept at
`docs/UPSTREAM-README.md` for reference.

Releases of upstream after v1.9.4 use a different license. This fork contains none of that code
and will not copy it.
