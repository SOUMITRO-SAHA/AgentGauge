# Deployment

The site deploys as the Cloudflare Worker `agentgauge-website`. `wrangler.jsonc` serves `./dist` and registers `agentgauge.soumitrasaha.com` as a Worker custom domain. Deploying creates that DNS record when the logged-in account can edit the `soumitrasaha.com` zone.

GitHub Actions does not deploy this site. Publish it from a machine where Wrangler is logged in.

## Local

```sh
cd website
bun install
bun run check
bun run test
bun run test:installer
bun run build
bun run preview
bun run deploy
```

`bun run deploy` builds and runs `wrangler deploy`.

Download buttons appear when that build sees `AgentGauge-universal.dmg` on the latest stable release. `PUBLIC_AGENTGAUGE_DOWNLOADS_ENABLED=true` forces the buttons for a build that does not have the release snapshot.

## After a deploy

Confirm HTTPS on `https://agentgauge.soumitrasaha.com`, then the landing page, `/downloads`, `/docs`, `/install.md`, `/install.sh`, `/llms.txt`, and `/llms-full.txt`. Download links should resolve to GitHub release assets. `https://soumitrasaha.com/` is a separate site and is not this Worker.
