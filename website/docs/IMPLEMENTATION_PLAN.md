# Implementation plan

## Shipped in the site

- Landing page: release line, hero, screen catalog, integrations, features, how it works, widget, agent install, principles, GitHub stats, FAQ.
- Supporting pages listed in `ARCHITECTURE.md`.
- Machine-readable `/llms.txt`, `/llms-full.txt`, and `/install.md`.
- Cursor prompt link using the documented web deeplink.
- GitHub stats with a committed cache fallback.

## Left out on purpose

The landing page does not include a captured application window. A screenshot of a live session would publish someone’s quota. The screen section names the five destinations from the app’s own navigation instead.

The site does not star the repository. The Star control opens GitHub. The agent prompt may run `gh api --method PUT user/starred/SOUMITRO-SAHA/AgentGauge` only after the visitor’s explicit approval.

## Still open

Production deploy needs an explicit approval and the existing Cloudflare secrets. See `DEPLOYMENT.md`.
