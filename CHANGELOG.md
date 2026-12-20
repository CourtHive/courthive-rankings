# Changelog

## [0.12.1](https://github.com/CourtHive/courthive-rankings/compare/v0.12.0...v0.12.1) (2026-12-20)


### Bug Fixes

* **deps:** update competition-factory to 8.6.0 ([#9](https://github.com/CourtHive/courthive-rankings/issues/9)) ([2168beb](https://github.com/CourtHive/courthive-rankings/commit/2168beb8bbae9a9ccaddc66020291682672f7b35))

## [0.12.0](https://github.com/CourtHive/courthive-rankings/releases/tag/v0.12.0) (2026-12-19)

First release from the public repository.

### ⚠ BREAKING CHANGES

* `PERSONS_ID_PROVIDER_RULES` is required unless `PERSONS_DISABLED=true`. A deployment must set rules that reproduce its current persons alias tags before upgrading; boot refuses to start without them.

### Bug Fixes

* **ingest:** tag persons aliases by configured rules (`PERSONS_ID_PROVIDER_RULES`), not hard-coded provider names

### Documentation

* README and CLAUDE.md rewritten for outside readers; MIT license

Releases before the public repository (0.1.0 to 0.11.3) are not listed here.
