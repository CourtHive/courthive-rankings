# Security Policy

## Reporting a vulnerability

**Please do not open a public issue for a suspected vulnerability.**

Email **[charles@courthive.com](mailto:charles@courthive.com)** with:

- what the issue is and which version you found it on,
- a reproduction — the smallest request or call sequence that demonstrates it,
- what an attacker gets out of it.

You can expect an acknowledgement within a few days. If the report is confirmed, you will be told
when a fix is released, and credited in the release notes unless you would rather not be.

## Supported versions

This is a service, not a library: security fixes go into the **latest release** only. Run the
latest release.

## Scope

`courthive-rankings` ingests published tournament results, computes ranking points and serves
ranking lists. Every `GET` is public by design; every other route requires the `X-Service-Token`
shared secret, and the service refuses to boot without one unless authentication is explicitly
disabled for local development. The realistic issues are these:

- **A write route reachable without the token** — any route that changes state, triggers a
  recomputation or accepts an ingest without presenting a valid `X-Service-Token`.
- **Data exposure through the public reads** — a `GET` that returns more than a published ranking
  list should: unpublished results, internal identifiers, or personal data beyond what the
  ranking itself shows.
- **Untrusted input handled unsafely** — an ingested tournament record or query parameter that
  causes SQL injection, unbounded work, or a crash.
- **A supply-chain problem** — anything unexpected in this repository's dependencies or build.

Out of scope here: the services rankings talks to (the persons service, the policy host, the
publishing server). If you are unsure where an issue belongs, send it to the address above anyway
and it will be routed.
