# Churn's server and web page

A fork of Churn, live for one household. The apps are in `malpern/churn-tvos`; a change that needs both is
reviewed whole before either ships, server first. Work from `deploy/linux-v0.4.5`, the branch that is live.

## Commits

Commit tested work on a branch and open a pull request against `deploy/linux-v0.4.5`. Merge and ship once every
required check passes. Never commit to that branch directly, bypass a failing check, or force push.

## Where things are

| Path | What |
| --- | --- |
| `server/backend/src/routes` | The API. `server/openapi.json` and the web page's types are generated from it: `npm run openapi` |
| `server/backend/src/direct-grab.ts`, `direct-import.ts`, `download-holds.ts` | A request's way from qBittorrent to the library, and the space it holds |
| `server/backend/src/upstream` | Jellyfin, Sonarr, Radarr, qBittorrent |
| `server/frontend/src/pages`, `src/features` | The web page |
| `server/frontend/demo` | Made-up answers to the web page, for trying it without a server |
| `torrent`, `src` | The VPN and download containers, and the `churn` command (Rust) |

## Check a change (in `server`)

```bash
npm run lint         # seconds: new problems only
npm run typecheck
npm test
npm run test:e2e -w frontend   # the web page in a browser, at desktop and phone width
```

Then use it: `npm run dev:demo -w frontend` opens the web page on made-up data. Each flow in
`server/frontend/e2e/dashboard.e2e.ts` shows how to reach that part of the page, and is the list of what works.
Look at it at both widths, and say in the pull request what you tried and what you could not.

A fix brings a test that fails without it. Take the fix out once and watch it fail.

## When a mistake repeats, add a check

First make it impossible (a type, a better function), then a lint rule in `server/eslint.config.js`, then a test.
Write it here only if none of those can catch it. Problems older than a rule are listed in
`server/eslint-suppressions.json`: never add to that list. After fixing some, run `npm run lint:fixed`.

## Downloads: easy to get wrong

- The tag `churn-imported` means **sent to Sonarr or Radarr**, not that the files landed. Only the library or its
  history shows that.
- A request whose answer was lost may have worked. Never send it again, and never read a timeout as a refusal.
- `test/import-crashes.test.ts` breaks every call an import makes, one at a time. When a call is added, it is
  covered; when a new way to fail turns up, add it there.

## Reviews

Two signed reviews in a row with important findings stop the next one. Get one fresh agent to read the whole
change, fix everything together, and record it as `churn.md` in the shared agent notes describes.

## Plans

When asked about beans, run `beans prime` and follow it. A plan for something with a bean goes in that bean; make
one only when Micah mentions beans.
