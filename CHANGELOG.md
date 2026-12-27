# Changelog

## [0.12.4](https://github.com/CourtHive/courthive-rankings/compare/v0.12.3...v0.12.4) (2026-12-27)


### Bug Fixes

* **deps:** update competition-factory to 8.8.0 ([#27](https://github.com/CourtHive/courthive-rankings/issues/27)) ([e7d5e53](https://github.com/CourtHive/courthive-rankings/commit/e7d5e53ce7096e7bd6eaa3205738b0a3dfb0d4b3))

## [0.12.3](https://github.com/CourtHive/courthive-rankings/compare/v0.12.2...v0.12.3) (2026-12-26)


### Bug Fixes

* **deps:** update competition-factory to 8.7.1 ([#23](https://github.com/CourtHive/courthive-rankings/issues/23)) ([14ce6ea](https://github.com/CourtHive/courthive-rankings/commit/14ce6eae26654d875b863cdd98f48f5b4285394e))

## [0.12.2](https://github.com/CourtHive/courthive-rankings/compare/v0.12.1...v0.12.2) (2026-12-25)


### Bug Fixes

* **deps:** update competition-factory to 8.7.0 ([#19](https://github.com/CourtHive/courthive-rankings/issues/19)) ([0dff690](https://github.com/CourtHive/courthive-rankings/commit/0dff69042f99d6655c1ca8e506e80c43ecdfd661))
* **types:** type the award-window re-exports explicitly ([#18](https://github.com/CourtHive/courthive-rankings/issues/18)) ([031e4fd](https://github.com/CourtHive/courthive-rankings/commit/031e4fdd53b4c9c64eee6e9a5a602951b380a633))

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
