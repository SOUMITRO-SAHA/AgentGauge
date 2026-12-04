# Deployment

The site deploys as the Cloudflare Worker `agentgauge-website`. `wrangler.jsonc` serves `./dist` and registers `agentgauge.soumitrasaha.com` as a Worker custom domain. Deploying creates that DNS record when the token can edit the `soumitrasaha.com` zone.

## Local

```sh
cd website
bun install
bun run check
bun run test
bun run test:installer
bun run build
bun run preview
```

`bun run deploy` builds and runs `wrangler deploy`. Do that only with approval.

## GitHub Actions

`.github/workflows/deploy-website.yml` builds and deploys on pushes to `main` that touch `website/**` or the workflow file, and on manual dispatch.

| Name | Kind | Role |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Secret | Workers deploy |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | Account |
| `AGENTGAUGE_DOWNLOADS_ENABLED` | Variable | Optional. `true` forces download actions even when the release snapshot is missing |

The build also shows download actions when the GitHub snapshot lists `AgentGauge-universal.dmg`.

## After a deploy

Confirm HTTPS on `https://agentgauge.soumitrasaha.com`, then the landing page, `/downloads`, `/docs`, `/install.md`, `/llms.txt`, and `/llms-full.txt`. Download links should resolve to GitHub release assets.

## This session

Deployment was not run. It waits for approval. Credentials were not read or printed.
