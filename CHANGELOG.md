# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- **Price-import history showed zeros.** All three import routes now write the same
  `result_json` shape (`total_rows`, `valid_updates`, `errors`, `mode`).
- **Partial Ozon rejections were reported as success.** The import result now shows
  the rejected items (`item_errors`) the same way the repricer log does; the API
  returns `rejected_count`, and `valid_updates` counts only accepted items.

### Added
- **`GET /stores/:id/pricing-view` on the external API.** The context version,
  policy limits, decisions in force and products of one store in a single
  read-only response, so an agent no longer needs `GET /context` and
  `GET /products` separately before pricing a store. Takes the `/products`
  parameters, including `fields=` and `format=compact`; 100 products by default,
  500 max. Existing responses are unchanged.
- **Context-saving parameters on the external API.** Everything this API returns
  is read by a language model and paid for in tokens; a 1 000-SKU catalogue in
  the old shape was ~258 000 tokens and did not fit in a context window at all.
  - `GET /products` accepts `fields=` (a list, or `default` for the pricing set)
    and `format=compact` (`{cols, rows}` instead of repeating every key in every
    object). Measured on live data, 500 products: 10 196 → 1 175 bytes, −88%.
  - `GET /pending` accepts `limit` (100 by default, 500 max), `since` and
    `summary=1`, which returns counts per status and the failures instead of
    every row. It was the only endpoint with no limit at all.
  - `GET /stores` returns the fields an agent needs; `?full=1` restores the wide
    view. `GET /pnl` puts its methodology text behind `?verbose=1`.
  - `GET /products` now also returns `management_mode`, `managed_by`,
    `strategy_type` and `in_experiment`, so ownership no longer requires a
    second call to `/context`.
  - `ETag` / `If-None-Match` documented — the server already answered `304`, but
    nothing said so, so agents re-read the briefing and context every turn.
- **Demo mode.** `npm run demo` seeds a synthetic catalogue — three stores, 42
  products, 60 days of sales, including items below floor, promotions under
  cost, missing cost prices and a running experiment — and starts the app, so
  the whole thing can be evaluated without a marketplace account. It refuses to
  run against a database that holds real stores, and the demo stores have the
  repricer switched off so nothing reaches a marketplace.
- Screenshots in the README, generated from that demo data.
- Trilingual documentation (English, Russian, Chinese) covering installation,
  usage, architecture, pricing strategies and the external API.
- `docker-compose.yml` for local development, with the production overlay split
  into `docker-compose.prod.yml`.
- `policy_require_floor`: a price write for a SKU whose break-even is unknown is
  now rejected instead of silently accepted.
- Continuous integration: lint, typecheck, tests, build, Docker image, and a
  guard that fails the build if a credential, database or spreadsheet is
  committed.
- `npm run seed` and `npm run typecheck` scripts.
- Tests for `lib/priceFloor.cjs`, previously the only one of the three pricing
  models without coverage.
- Keyboard access: visible `:focus-visible` rings, sortable table headers
  reachable by keyboard with `aria-sort`, labels on icon-only buttons, sidebar
  labels revealed on focus, and `prefers-reduced-motion` support.
- Responsive breakpoints for the header, sidebar and layout.
- Confirmation dialogs on the kill switch and on bulk promotion exit.

### Changed
- **`409 context_stale` no longer returns the entire context.** It answers with
  `current_version`, `your_version` and `changed` — the decisions and managed
  SKUs that moved. The old behaviour cost tens of thousands of tokens per
  collision on a large catalogue, to report that one decision had changed.
- `store_id` and `run_id` are no longer repeated in every row of
  `/repricer-logs` and `/pending`. The first is already in the URL and the
  second is a UUID, which costs about 27 tokens — as much as a sentence.
- **Breaking.** `dry_run` now defaults to `true` on external API price writes.
  Clients that relied on the previous default must pass `dry_run: false`
  explicitly.
- **Breaking.** `ADMIN_PASSWORD` is required to seed the first administrator and
  must be at least 12 characters. The previous default password is gone.
- `BETTER_AUTH_SECRET` is now validated at startup; production refuses to run
  without it.
- CORS and `trustedOrigins` are restricted to configured origins instead of
  reflecting any origin alongside session credentials. Outside production the
  Vite dev origin is added automatically, since the UI and the API are served
  from different ports during development.
- The public DNS override is opt-in via `FORCE_PUBLIC_DNS=1` rather than always
  on — it used to reroute every lookup the process made.
- The Vite dev server proxies to `localhost:3001` by default, configurable
  through `VITE_API_TARGET`.

### Fixed
- **`.env` was never read.** There is no dotenv dependency, and variables only
  ever arrived through Docker's `environment:` block — so outside Docker
  `cp .env.example .env` did nothing: the server opened the default database
  while `npm run seed` wrote the administrator into another one, and login
  failed with no indication why. Added a dependency-free loader; real
  environment variables still take precedence.
- **The Ozon price floor was silently disabled when the tax rate was zero.**
  `computeFloorMinPrice` treated `0` as "not set" and returned `null`, so sellers
  on a patent, self-employed or VAT-exempt regime got no floor protection at all
  on Ozon — while Wildberries and Yandex Market kept protecting them. Zero is now
  a real rate, and the case is covered by tests.
- `setupFiles` in the Vitest config resolved against the outer workspace when the
  project was checked out inside another repository, which made the whole suite
  fail to start.
- `lib/__tests__/apiKeyAuth.test.mjs` transitively opened the database at the
  default path, leaving a stray `ozon.db` in the repository root after every run.
- A donut chart segment offset was accumulated in a mutable variable during
  render; it is now derived from the segment list.

### Removed
- The order-picking module and its MoySklad integration. It was a separate
  domain that shared little with pricing.
- The unused `sqlite3` dependency, which sat next to `better-sqlite3` and
  compiled from source on every install.

## [3.0.0]

First public release. Extracted from a private repository that had been running
three live stores since March 2026; earlier history is not published because it
contains credentials and commercial data.

Includes: the reference-price repricer for Ozon, Wildberries and Yandex Market;
per-platform break-even floors; promotion auto-exit with an allowlist; the
cross-platform master price; Bayesian ladder price experiments; the decision
cockpit; price-application verification; API self-diagnostics; the external HTTP
API with the multi-agent governance layer; and S3 backups.
