# Ciral — Vercel staging (original frontend restored, v1.2.0)

Live staging: https://ciral-vercel.vercel.app/ — repo `mhkh-stock/ciral-vercel`
only. The original Ciral frontend (`index.html`, `admin.html`,
`customer.html`, `manager.html`, `contact.html`, `info.html` + their JS and
`styles.css`) is restored in full; only API calls were adapted to this
deployment's cookie-session + CSRF endpoints (no bearer tokens in
localStorage). Backend: Vercel Function (`api/index.mjs` → `lib/core.mjs`) +
Neon Postgres. SAMPLE products are labelled and cannot be bought; Cash on
Delivery / manual JazzCash/Easypaisa/Bank Transfer labels are honest — no
online gateway. Known gaps: the `staff` role is not available on this
deployment (Manager/Customer only, shown disabled in Admin), and product
delete is a soft delete so past orders keep their history. The original
app/repo is untouched; sections below are conversion history.

## What it does
- Storefront: search/filter (dynamic categories)/sort, deals with real
  end times, best-sellers from real orders only, product detail/reviews
  (delivered-purchase only), wishlist, cart (localStorage, corruption-safe).
- Checkout: server re-pricing (client prices ignored), atomic stock
  decrement, coupon rules (expiry/min/max-uses, admin-created only — no
  seeded WELCOME10), PK phone validation, delivery snapshot always from
  the typed form (repeat phone never reuses an old address), idempotency
  key (double-submit = one order), rate limits.
- Payments honest: Cash on Delivery = pay on delivery; JazzCash /
  Easypaisa / Bank Transfer = manual payment, dispatch blocked until an
  admin marks it verified. No gateway claimed. Delivery free (as before).
- Guest tracking (order id + phone), my orders, addresses, messages,
  in-app admin/manager alerts + low-stock, cancel with one-time stock
  restore, status flow Pending → Shipped → In Route → Delivered.
- Auth: cookie sessions only (no tokens in localStorage), CSRF, manager
  approval, suspended sessions revoked. No seeded accounts/passwords.
  SAMPLE products labelled, stock 0, cannot be bought. Revenue counts
  delivered orders only.

## Environment variables (names only — Hashir sets values in Vercel)
| Name | Notes |
|---|---|
| `ADMIN_EMAIL` | Admin email; with `ADMIN_PASSWORD` creates admin at first sign-in. |
| `ADMIN_PASSWORD` | 12+ chars. Unset/short = fail-closed, no admin sign-in. `ADMIN_FORCE_PASSWORD_RESET=1` rotates once. |
| `THROTTLE_SALT` | Optional. |
| `DATABASE_URL` (or `POSTGRES_URL`/`NEON_DATABASE_URL`) | Neon Postgres connection string, set in Vercel env. |
No email is sent by Ciral (alerts are in-app), so no Brevo vars.

## Local test
```
npm install
npm test
npm run build
```
## Deploy (parent/Hashir — credit discipline first)

Original stays live and untouched until Hashir decides cutover. Do NOT
push this folder into the original app repo (auto-deploy there can wipe
the live DB / restore old env). Deploy as a NEW Netlify site.

1. Record credit balance. `cd ciral-netlify` · `npm install` · `npm test` · `npm run build`.
2. Netlify CLI ≥26, `netlify login` (Hashir), then
   `netlify sites:create --name ciral` (or `netlify link`).
   Build settings if asked: command `npm run build`, publish `public`,
   functions `netlify/functions`, Node 22 (also in netlify.toml).
   If the site is ever connected to Git, turn OFF automatic production
   deploys (Site settings → Build & deploy → Continuous deployment).
3. Hashir sets env vars (names below) in Netlify dashboard → Site
   configuration → Environment variables. Values never in chat/code.
   Safe to deploy before this: admin/OTP fail closed, public site works.
4. Preview deploy (free): `netlify deploy --build` — provisions a preview
   DB branch + applies migrations. Test the draft URL (checklist below).
5. ONE production deploy (15 credits): `netlify deploy --build --prod`.
   Re-run checks, record credit balance after.
6. Cutover only on Hashir's word, after data import is verified on the
   preview branch (see migration checklist). Rollback = republish the
   previous deploy in the dashboard; migrations are forward-only.

Preview checklist: SAMPLE labels + cannot buy, add real product as
admin, checkout COD + manual payment (dispatch blocked → mark paid →
ship), guest tracking, cancel restores stock, `/health`, mobile layout.

## Data migration + cutover checklist
1. Wake/check the SnapDeploy original; export DB first:
   `node scripts/export-sqlite.mjs <db-file> export.json` (password
   hashes/sessions excluded; old seeded accounts must be suspended /
   re-created, never trusted). Old `price/total/discount` columns are
   renamed by the importer.
2. `node scripts/import-export.mjs export.json import.sql` on the
   preview DB branch; verify products/orders/customers; production only
   on Hashir's word. Original stays live until verified cutover.
3. Product images: re-upload into Blobs via admin UI (export holds URLs
   only).

## Credit estimate (shared Free plan: 300 credits/month, all sites)

Rates: production deploy 15 credits · previews free · bandwidth 20/GB ·
requests 2/10k. Estimates, to be measured on the first preview/prod deploy:

| Scenario | Deploys | Bandwidth | Requests | Est. total |
|---|---:|---:|---:|---:|
| Quiet (few visitors, 1 prod deploy/mo) | 15 | ~0.2 GB = 4 | ~20k = 4 | **~23/mo** |
| Busy (daily orders/listings, 2 prod deploys/mo) | 30 | ~2 GB = 40 | ~200k = 40 | **~110/mo** |

Images served through Functions count as bandwidth + requests — keep
gallery/product images small. If credits run out, ALL team sites pause
until the next cycle (no bill). Batch deploys; preview first (free).

## Limits / what breaks
- Single-store staff scope: any approved manager sees all orders/customers
  (as in the original) — not a marketplace seller model.
- No email/SMS/WhatsApp notifications, no payment gateway, no delivery
  fee/zones, no password-reset email (admin re-creates accounts).
- pg-mem ≠ real Postgres/Netlify: provisioning, Blobs, routing and
  credit burn proven only by preview deploy. Preview DB branch forks
  production — treat preview data as real.

## Updates

This app checks for updates automatically: `public/update.js` compares its
`APP_VERSION` against `public/version.json` on load and every 30 minutes,
and shows an "Update now" banner when a newer version is live. A small
version chip in the bottom-right corner also lets users check manually.

On every push, bump the version in all three places so they stay in sync:

1. `public/version.json` — `version` (and `buildDate` / `notes`)
2. `public/update.js` — `APP_VERSION`
3. `package.json` — `version`

Pushing to GitHub (`main`) auto-deploys on Vercel; once the deploy is live,
users on the old version get the update banner and can update in one tap.
