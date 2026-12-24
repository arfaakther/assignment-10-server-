# KrishiHaat Backend — Farm-to-Home Harvest Pre-Order Platform (API)

Express + MongoDB REST API powering the KrishiHaat frontend (companion repo:
`CropShop`). It provides authentication (Better Auth), crops, harvest
batches, orders with stock reservations, SSLCommerz payments with
server-side validation and refunds, operator sales statistics, admin
management, and a Gemini-powered AI assistant.

## Main features

- **Auth** — Better Auth email/password (+ optional Google), JWT plugin for
  API calls; role + verified checks always re-read from MongoDB per request.
- **Catalog & batches** — admin-managed crops; verified operators publish
  harvest batches (owner-only edit/delete with sold-quantity protection,
  Open → Dispatched → Delivered / Cancelled lifecycle, public marketplace
  listing with search/filter/sort/pagination).
- **Orders** — buyers pre-order; stock is reserved atomically at order
  creation and deducted exactly once after validated payment.
- **Payments** — SSLCommerz sandbox/live: initiation, browser + IPN
  callbacks verified server-to-server via the Validation API, idempotent
  settlement, reconciliation, and a durable refund-case flow for admin
  processing.
- **Operator sales** — overview/per-batch revenue & quantity statistics
  computed by aggregation over successful paid orders (never summed
  gateway-side).
- **Admin** — users, operator verification (approve/reject/unverify),
  batches, orders, payment-transaction ledger, total valid revenue and
  revenue-by-category aggregations, crop CRUD.
- **AI assistant** — `POST /api/ai/chat` proxies Google Gemini; the API key
  exists only in this backend's `.env`.

## Technologies

Node.js (ES modules) · Express 5 · Mongoose 9 / MongoDB · Better Auth 1.7
(mongo adapter + JWT plugin) · Zod validation · Helmet + CORS + rate
limiting · SSLCommerz v4 API · Gemini REST API

## API overview (all under `/api`)

| Area | Examples |
|---|---|
| Auth (Better Auth) | `/auth/*` (sign-up, sign-in, session, token, jwks, Google callback) |
| Health | `GET /health` |
| Crops | `GET /crops`, admin `POST/PATCH/DELETE /crops` |
| Batches | `GET /batches`, `GET /batches/:id`, operator `POST/PATCH/DELETE /batches`, `GET /batches/operator/mine` |
| Orders | `POST /orders`, buyer `GET /orders/mine`, operator `GET /orders/operator/mine` |
| Payments | `POST /payments/initiate`, `POST /payments/retry`, callbacks `/payments/success|fail|cancel|ipn` |
| Operator sales | `GET /operator/sales/overview`, `/operator/sales/batches`, `/operator/sales/batches/:id` |
| Admin | `/admin/stats`, `/admin/revenue/by-category`, `/admin/transactions`, `/admin/users`, `/admin/operators`, `/admin/batches`, `/admin/orders`, `/admin/refunds` |
| AI | `POST /ai/chat` |

Protected routes require `Authorization: Bearer <JWT>` (from
`GET /api/auth/token` with a session cookie); admin routes additionally
require the `admin` role in MongoDB.

## Backend setup (beginner-friendly)

Prerequisites: **Node.js 18+** and a MongoDB database (local install or a
free MongoDB Atlas cluster).

```bash
# 1. Install dependencies
npm install

# 2. Environment: copy the example and fill in YOUR values
copy .env.example .env          (Windows)
# cp .env.example .env          (macOS/Linux)

# 3. (Optional) Seed demo crops + status-mix batches — safe to re-run
npm run seed

# 4. Start the server (http://localhost:5000)
npm run dev        # nodemon, auto-restart on changes
# npm start        # plain node
```

Then start the frontend (`npm run dev` in the `CropShop` folder →
http://localhost:3000).

### Environment variables

Copy `.env.example` to `.env` and fill in your own values. **Never commit
`.env`.** Variable names and local defaults:

| Name | Purpose | Local example |
|---|---|---|
| `PORT` | API port | `5000` |
| `NODE_ENV` | `development` locally; `production` when deployed | `development` |
| `CLIENT_URL` | Frontend origin allowed by CORS | `http://localhost:3000` |
| `FRONTEND_URL` | Frontend origin for post-payment buyer redirects | `http://localhost:3000` |
| `MONGODB_URI` | MongoDB connection string | `mongodb://localhost:27017/cropshop` or your Atlas `mongodb+srv://…` URI |
| `BETTER_AUTH_SECRET` | Signs sessions/cookies — generate a long random value (`openssl rand -base64 32`); required (32+ chars) in production | *(your secret)* |
| `BETTER_AUTH_URL` | Public auth origin — the **frontend** origin, because the frontend rewrites `/api/auth/*` to this backend (same-origin cookies; OAuth callbacks, JWT issuer) | `http://localhost:3000` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional Google sign-in; leave empty to disable | *(empty)* |
| `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD` | Your SSLCommerz sandbox/live store credentials | *(from merchant panel)* |
| `SSLCOMMERZ_IS_LIVE` | `false` = sandbox, `true` = live | `false` |
| `SSLCOMMERZ_SUCCESS_URL`, `SSLCOMMERZ_FAIL_URL`, `SSLCOMMERZ_CANCEL_URL`, `SSLCOMMERZ_IPN_URL` | Publicly reachable backend callback URLs, e.g. `http://localhost:5000/api/payments/success` | *(your backend URL)*/api/payments/… |
| `GEMINI_API_KEY` | Google AI Studio key — **backend only, never expose to the frontend** | *(your key)* |
| `GEMINI_MODEL` | Gemini model name | `gemini-2.5-flash` |
| `GEMINI_TIMEOUT_MS` | AI request timeout | `20000` |

### Authentication configuration

- Email/password is enabled by Better Auth; passwords are hashed by Better
  Auth (scrypt) — never store or log plaintext passwords.
- Roles: `user` (buyer), `operator`, `admin`. Public registration can only
  create buyer/operator; **the first admin is provisioned by setting
  `role: "admin"` directly on a user document in MongoDB** by the project
  owner. There is no endpoint to create/promote admins.
- Operators must be verified (`isVerified: true`, set by an admin) before
  they can publish/manage batches or view sales.
- Google sign-in activates automatically when both Google credentials are
  set; register the app's redirect URI as
  `<BETTER_AUTH_URL>/api/auth/callback/google` in Google Cloud Console.

### SSLCommerz sandbox configuration

1. Create a sandbox merchant account/panel credentials from SSLCommerz and
   put the store id/password in `.env`.
2. Keep `SSLCOMMERZ_IS_LIVE=false` for sandbox. The four callback URLs must
   be **publicly reachable** by SSLCommerz (a tunnel like ngrok works for
   local IPN testing; plain localhost cannot receive IPN).
3. Browser callbacks are never trusted directly: every success is confirmed
   server-to-server through the Validation API before an order is marked
   paid or stock is deducted.
4. For live mode set `SSLCOMMERZ_IS_LIVE=true` plus live credentials and
   `https://` callback URLs — the server refuses to start in live mode
   without them.

### Gemini configuration

Get a key from Google AI Studio and set `GEMINI_API_KEY` (and optionally
`GEMINI_MODEL`) in this backend's `.env` only. While the key is empty the
AI endpoint returns a clear "not configured" error and the rest of the API
keeps running.

### Seed data

`npm run seed` is idempotent — safe to run repeatedly:

- Crops are **upserted by the unique `name`** (a plain insert would throw
  duplicate-key errors on re-runs because `name` has a unique index).
- Four demo batches (sold-out, dispatched, delivered, cancelled) are
  created only when their fixed titles are missing, attached to existing
  verified operators and crops.
- It never creates users, orders, or payments — paid orders only ever come
  from the real SSLCommerz flow.

## Deployment notes

1. Set `NODE_ENV=production` with a strong `BETTER_AUTH_SECRET`; the server
   refuses to start in production without one, or if `BETTER_AUTH_URL`,
   `CLIENT_URL`, or `FRONTEND_URL` are not `https://` URLs.
2. Deploy behind HTTPS with a public backend URL; point the frontend's
   `NEXT_PUBLIC_API_URL`, CORS (`CLIENT_URL`), trusted origins, and
   SSLCommerz/IPN callbacks at the deployed origins.
3. Keep sandbox mode until live store credentials and callback URLs are
   ready.
