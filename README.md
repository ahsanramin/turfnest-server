<h1 align="center">
  <img src="https://turfnest-server.vercel.app/turfnest-logo.webp" alt="TurfNest — Book. Play. Repeat." width="280" align="middle" />
  TurfNest
</h1>

## 🏟️ TurfNest Server

> **Book. Play. Repeat.** — the API behind TurfNest, a turf booking platform for Bangladesh.
> Players discover and book turfs, owners manage grounds and bookings, admins keep the marketplace clean.

**Stack:** Express · TypeScript (strict, zero JS app files) · MongoDB native driver · JWT · bcrypt · Zod · Stripe (sandbox) · Helmet · CORS allow-list

🌐 **Live server:** https://turfnest-server.vercel.app ·
**Live client:** https://turfnest-client.vercel.app ·
**Client repo:** https://github.com/ahsanramin/turfnest-client

Landing + API reference served at `/` and `/docs` · Health at `/health`

---

## 🚀 Quick start

```bash
npm install
cp .env.example .env   # fill in MONGODB_URI + JWT_SECRET at minimum
npm run dev            # tsx watch (development)
npm run build          # tsc -> dist/
npm start              # node dist/index.js
```

The server boots even without a database: the MongoDB connection is **lazy**
(opened on the first data request, test accounts seeded on first use), so
`/health` always answers — `ok` when connected, `degraded` with the reason
when not. This keeps serverless cold starts cheap and misconfiguration
diagnosable instead of crash-looping.

## 🔑 Demo accounts (auto-seeded when the DB is empty)

| Role   | Email                  | Password    |
| ------ | ---------------------- | ----------- |
| Player | `player@turfnest.demo` | `Player@123` |
| Owner  | `owner@turfnest.demo`  | `Owner@123`  |
| Admin  | `admin@turfnest.demo`  | `Admin@123`  |

No fake turfs are seeded. Previously seeded demo turfs and their bookings,
payments and reviews are removed automatically on startup. Real listings appear
only after an owner creates one and an admin approves it.
An extra real admin can be seeded via `ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD`.

## 🔐 Authentication & token storage

- **Email/password:** passwords hashed with bcrypt; register accepts only
  `player | owner` — nobody can self-register as admin.
- **Google OAuth:** the client sends Google's authorization `code` to
  `POST /api/auth/google`; the exchange happens **server-side** with the
  client secret (redirect URI `{CLIENT_URL}/auth/google/callback`), the
  verified profile is upserted, and our own JWT is issued. New Google users
  start as players.
- **Token:** a JWT (`sub`, `email`, `role`, 7-day expiry) returned as
  `{ token, user }`. The client stores it (e.g. `localStorage`) and sends
  `Authorization: Bearer <token>`. Because a browser-stored token is
  readable by page scripts, the token is deliberately **not** trusted for
  authorization decisions: `verifyToken` re-reads the user from MongoDB on
  every request, so role changes and **admin blocks take effect
  immediately**, even for already-issued tokens. (If the client later moves
  to httpOnly cookies, only the transport changes — the middleware stays.)

## 🛡️ Permission matrix

| Capability                                   | Public | Player | Owner | Admin |
| -------------------------------------------- | :----: | :----: | :---: | :---: |
| Browse / search approved turfs, availability |   ✅   |   ✅   |  ✅   |  ✅   |
| Register / login / Google sign-in            |   ✅   |   —    |   —   |   —   |
| Create booking, pay, review completed booking|        |   ✅   |       |       |
| Cancel own booking                           |        |   ✅   |       |  ✅   |
| Create turf (→ pending), edit/delete own     |        |        |  ✅   |  ✅   |
| Approve/reject/complete bookings on own turf |        |        |  ✅   |  ✅   |
| Approve/reject turfs, feature turfs          |        |        |       |  ✅   |
| Manage users (role, block/unblock)           |        |        |       |  ✅   |
| View all bookings / payments, global stats   |        |        |       |  ✅   |
| Upload images (ImgBB)                        |        |        |  ✅   |  ✅   |
| Own notifications, role-aware stats          |        |   ✅   |  ✅   |  ✅   |

Middleware: `verifyToken` → `verifyPlayer` / `verifyOwner` / `verifyAdmin`
(+ ownership checks inside handlers, e.g. an owner can only touch their own
turfs/bookings; a player only their own bookings/payments).

## 📚 API overview

| Area | Endpoints |
| ---- | --------- |
| Health | `GET /health` |
| Turfs | `GET /api/turfs?search&sport&area&minPrice&maxPrice&indoorOutdoor&surface&sort&page&limit` → `{ data, total, page, totalPages }` · `GET /api/turfs/:id` · `GET /api/turfs/:id/availability?date=` · `GET /api/turfs/:id/reviews` · `POST /api/turfs` (owner, pending) · `GET /api/turfs/mine` · `PATCH/DELETE /api/turfs/:id` |
| Auth | `POST /api/auth/register` · `POST /api/auth/login` · `POST /api/auth/google {code}` · `GET/PATCH /api/auth/me` |
| Bookings | `POST /api/bookings` · `GET /api/bookings/mine` · `GET /api/bookings/owner` · `GET /api/bookings` (admin) · `PATCH /api/bookings/:id/status` · `DELETE /api/bookings/:id` |
| Payments | `POST /api/payments/checkout {bookingId}` · `POST /api/payments/verify {sessionId}` · `GET /api/payments/mine` · `GET /api/payments/owner` · `GET /api/payments` (admin) |
| Reviews | `POST /api/reviews` (completed booking, once) · `GET /api/reviews?turfId=` |
| Notifications | `GET /api/notifications` · `PATCH /api/notifications/:id/read` · `PATCH /api/notifications/read-all` |
| Admin | `GET /api/admin/users` · `PATCH /api/admin/users/:id {role,isBlocked}` · `GET /api/admin/turfs?status=` · `GET /api/admin/stats` |
| Stats | `GET /api/stats/public` · `GET /api/stats/me` (role-aware, 7-day chart series) |
| Upload | `POST /api/upload` (multipart `image`, owner/admin → ImgBB) |

Collections: `users`, `turfs`, `bookings`, `payments`, `reviews`, `notifications`.

## 🧠 Design decisions

1. **No double-booking, with a payment hold.** A new booking is `pending` +
   `unpaid` and holds its slot for **15 minutes**. Overlap is checked against
   approved bookings, paid pending bookings, and unpaid pending bookings
   whose hold is still live — so a player can pay without losing the slot,
   and an abandoned checkout releases it automatically. No cron job needed:
   expiry is evaluated in the overlap query itself. Booking rules are also
   enforced server-side: **1–3 hours** per booking, at most **30 days**
   ahead, no past slots, and **no cancellation within 24 hours** of the slot
   (admin excepted). Once a booking is **paid or approved** the server issues
   a human reference like `TRF-8K2QX4`, shown in every dashboard.
2. **Server-computed money.** Booking `amount = pricePerHour × durationHours`
   is calculated on the server; any client-sent amount is ignored.
3. **Stripe sandbox without webhooks.** `POST /payments/checkout` creates a
   Checkout Session (metadata carries `bookingId`); Stripe redirects to
   `CLIENT_URL/payment/success?session_id=…`; the client then calls
   `POST /payments/verify`, which **retrieves the session from Stripe**,
   checks `payment_status`, metadata ownership and the exact amount, and
   only then marks the booking paid. A forged success URL pays nothing.
   Verification is **idempotent** — a unique index on
   `payments.transactionId` (the session id) guarantees one payment record
   per session, even under concurrent verify calls. Booking amounts are BDT;
   the sandbox session charges USD cents equal to the BDT amount
   (৳1500 → $15.00) to avoid currency-support surprises, with the BDT figure
   kept as the source of truth and verified server-side.
4. **Approval-gated marketplace.** Owner-created turfs start as `pending`
   and are invisible publicly until an admin approves them; only admins can
   change turf status or feature a turf.
5. **Reviews you can trust.** Only a **completed** booking can be reviewed,
   exactly once (unique index on `reviews.bookingId`); the turf's rating is
   recomputed from all reviews after each insert.
6. **Graceful degradation.** Missing `STRIPE_SECRET_KEY` (embedded Elements: client also needs `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` in turfnest-client; endpoints `POST /payments/payment-intent` + `POST /payments/verify-intent`, no hosted-checkout redirect — POST /payments/checkout returns 410) / `IMGBB_API_KEY` /
   Google credentials return clear `503`s instead of crashing; missing
   `MONGODB_URI` still serves the landing page and a degraded `/health`.
7. **Validation everywhere.** Zod schemas on every write endpoint, Helmet
   headers, and a CORS allow-list from `CLIENT_URL` (comma-separated; the
   first origin is used for OAuth/Stripe return URLs).

## ⚙️ Environment variables

See [`.env.example`](.env.example): `PORT`, `NODE_ENV`, `CLIENT_URL`,
`JWT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MONGODB_URI`,
`STRIPE_SECRET_KEY`, `IMGBB_API_KEY`, `ADMIN_NAME`, `ADMIN_EMAIL`,
`ADMIN_PASSWORD`, optional `SMTP_HOST/PORT/USER/PASS/FROM`.

## ☁️ Deployment

`vercel.json` deploys `src/index.ts` as a serverless function (the app is
exported; `listen()` only runs outside Vercel). Set the env vars in the
hosting dashboard — never commit real secrets.


## Money rules

- **Each turf has its own ৳100,000 publish fee** (`purpose=turf_fee`, embedded Stripe Elements on `/payment/owner-fee?turfId=…`, server-verified, no webhook). **No turf is published until that turf's fee is paid** — it stays pending/hidden, admin approval is blocked (403). Legacy per-owner `owner_fee` payments were credited to one turf of that owner; every other turf paid its own fee (30 turfs = ৳3,000,000). After the fee is paid, the admin manually approves the turf from **Dashboard → Turf approvals** to publish it, and can **unpublish any published turf at any moment** from the same page (`PATCH /api/admin/turfs/:id/publish`); unpublished turfs are hidden from public listing, detail and booking, the owner is notified, and the admin can publish them again later. Admin income = 10% booking commission + per-turf fees collected/due.
- On every **paid booking**, the admin takes **10% commission** and the owner nets **90%**, calculated only from real paid bookings.
- Players first review the booking on TurfNest's own premium payment page (`/payment/[bookingId]`); only the final card step opens Stripe's secure sandbox checkout, and the server verifies payment afterwards (no webhook).
