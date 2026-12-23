<div align="center">

<img src="https://turfnest-client.vercel.app/turfnest-logo.webp" alt="TurfNest logo" width="220" />

# TurfNest Server

### 🏟️ Book. Play. Repeat. — the API behind TurfNest

**Express + TypeScript + MongoDB** REST API for a premium turf & court booking platform for Bangladesh: players book and pay, owners list grounds, the admin approves, unpublishes and watches every taka.

<br />

[![Live Server](https://img.shields.io/badge/🖥️_Live_Server-turfnest--server.vercel.app-0f766e?style=for-the-badge)](https://turfnest-server.vercel.app)
[![Live Client](https://img.shields.io/badge/🌐_Live_Client-turfnest--client.vercel.app-16a34a?style=for-the-badge)](https://turfnest-client.vercel.app)
[![Client Repo](https://img.shields.io/badge/📦_Client_Repo-turfnest--client-111827?style=for-the-badge&logo=github)](https://github.com/ahsanramin/turfnest-client)

![Express](https://img.shields.io/badge/Express-4-000000?style=flat-square&logo=express)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6?style=flat-square&logo=typescript)
![MongoDB](https://img.shields.io/badge/MongoDB-Native_Driver-47a248?style=flat-square&logo=mongodb)
![JWT](https://img.shields.io/badge/Auth-JWT_+_Google_OAuth-ff9800?style=flat-square&logo=jsonwebtokens)
![Stripe](https://img.shields.io/badge/Stripe-Sandbox_No_Webhook-635bff?style=flat-square&logo=stripe)
![Zod](https://img.shields.io/badge/Validation-Zod-3e67b1?style=flat-square)
![Vercel](https://img.shields.io/badge/Deployed_on-Vercel-000000?style=flat-square&logo=vercel)

</div>

---

> Built by **Ahsan Labib Ramin** for the Programming Hero **Web Instructor Trainee (Mentor Track) Task Assessment**.

## 🚀 Live links

| Surface | Link |
| --- | --- |
| 🖥️ Server API (this repo) | https://turfnest-server.vercel.app |
| 📚 API docs | https://turfnest-server.vercel.app/docs |
| ❤️ Health check | https://turfnest-server.vercel.app/health |
| 🌐 Client | https://turfnest-client.vercel.app |
| 📦 Client repository | https://github.com/ahsanramin/turfnest-client |

## ✨ Highlights

- **Per-turf publish fee gate** — every turf carries its own **৳100,000** fee; unpaid turfs are hidden from public listing/detail/booking and cannot be approved
- **Manual admin approval + unpublish anytime** — admin approves from Turf approvals and can unpublish/republish any turf at any moment
- **Stripe sandbox, server-verified** — PaymentIntent created and verified on the server, **no webhook**, hosted checkout disabled (`410`)
- **10% / 90% split** — admin commission and owner net computed from real paid bookings
- **Role middleware** — `verifyToken` re-reads the user from MongoDB on every request, so blocks and role changes apply immediately
- **Honest data** — no fake/seed turfs; listings exist only after a real owner adds one, pays its fee, and an admin approves it
- **Lazy MongoDB connection** — `/health` always answers (`ok` / `degraded`), cheap serverless cold starts
- **Notifications** — bookings, payments, turf submissions/approvals, fee payments, reviews

## 💰 Money rules

| Rule | Detail |
| --- | --- |
| **Publish fee** | **৳100,000 per turf** — *age taka, pore publish*. Each turf's own fee must be paid before it can be approved or shown publicly |
| **Approval** | After payment, admin **manually approves**; admin may **unpublish any turf at any moment** (republish still requires fee paid) |
| **Booking commission** | Admin **10%**, owner **90%** net per paid booking |
| **Verification** | Server retrieves the PaymentIntent from Stripe and checks amount/currency/status before marking anything paid — idempotent, no webhook |

## 👥 Roles & permissions

| Capability | Public | Player | Owner | Admin |
| --- | :---: | :---: | :---: | :---: |
| Browse approved turfs, availability, reviews | ✅ | ✅ | ✅ | ✅ |
| Register / login / Google sign-in | ✅ | — | — | — |
| Create booking, pay, review completed booking | — | ✅ | — | — |
| Cancel own booking | — | ✅ | — | ✅ |
| Create turf (→ pending), edit/delete own | — | — | ✅ | ✅ |
| Pay per-turf publish fee | — | — | ✅ | — |
| Approve/reject/complete bookings on own turf | — | — | ✅ | ✅ |
| Approve / reject / unpublish / republish turfs | — | — | — | ✅ |
| Manage users: role, block, **delete** | — | — | — | ✅ |
| All bookings, payments ledger, platform income | — | — | own | ✅ |
| Upload images (ImgBB via API) | — | — | ✅ | ✅ |
| Own notifications & role-aware stats | — | ✅ | ✅ | ✅ |

## 📚 API reference

Base URL: `https://turfnest-server.vercel.app` · Auth: `Authorization: Bearer <JWT>`

### Health & docs
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | Public | DB connection status |
| GET | `/` · `/docs` | Public | Landing + API reference |

### Auth — `/api/auth`
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/register` | Public | Register as player/owner (never admin) |
| POST | `/login` | Public | Email/password → JWT |
| POST | `/google` | Public | Exchange Google code server-side → JWT |
| GET | `/me` | Signed-in | Current profile |
| PATCH | `/me` | Signed-in | Update profile |

### Turfs — `/api/turfs`
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/` | Public | Search/filter/sort/paginate approved, fee-paid turfs |
| GET | `/:id` | Public | Turf detail (slug or ID) |
| GET | `/:id/availability?date=` | Public | Booked slots for a date |
| GET | `/:id/reviews` | Public | Turf reviews |
| POST | `/` | Owner | Create turf (starts pending) |
| PATCH | `/:id` | Owner/Admin | Edit turf |
| DELETE | `/:id` | Owner/Admin | Delete turf |

### Bookings — `/api/bookings`
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/` | Player | Create booking (1–3h, 30-day window, no double-booking) |
| GET | `/mine` | Player | My bookings |
| GET | `/owner` | Owner | Requests on my turfs |
| GET | `/:id` | Owner of booking | Booking detail |
| GET | `/` | Admin | All bookings |
| PATCH | `/:id/status` | Owner/Admin | Approve / reject / complete / cancel |
| DELETE | `/:id` | Player/Admin | Cancel booking (24h rule) |

### Payments — `/api/payments`
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/payment-intent` | Player | Create Stripe PaymentIntent for a booking |
| POST | `/verify-intent` | Player | Server-verify intent → mark paid |
| GET | `/turf-fee/:turfId` | Owner | One turf's publish-fee status |
| POST | `/turf-fee/payment-intent` | Owner | Pay a turf's ৳100,000 fee |
| POST | `/turf-fee/verify-intent` | Owner | Server-verify fee payment |
| POST | `/checkout` | — | **410** — hosted checkout disabled by design |
| GET | `/mine` | Player | My payments |
| GET | `/owner` | Owner | Earnings (90% net) |
| GET | `/` | Admin | Full payments ledger |

### Reviews, notifications, stats, upload
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/api/reviews` | Player | Review a completed booking (once) |
| GET | `/api/reviews?turfId=` | Public | Reviews for a turf |
| GET | `/api/notifications` | Signed-in | My notifications |
| PATCH | `/api/notifications/:id/read` | Signed-in | Mark one read |
| PATCH | `/api/notifications/read-all` | Signed-in | Mark all read |
| GET | `/api/stats/public` | Public | Homepage counters |
| GET | `/api/stats/me` | Signed-in | Role-aware dashboard stats + charts |
| POST | `/api/upload` | Owner/Admin | Image upload → ImgBB |

### Admin — `/api/admin`
| Method | Endpoint | Access | Purpose |
| --- | --- | --- | --- |
| GET | `/users` | Admin | All users |
| PATCH | `/users/:id` | Admin | Change role / block-unblock |
| DELETE | `/users/:id` | Admin | Delete user (cascade; self/last-admin protected) |
| GET | `/turfs?status=` | Admin | Turfs by status (pending/approved/rejected/unpublished) |
| PATCH | `/turfs/:id` | Admin | Approve / reject / feature (fee gate enforced) |
| PATCH | `/turfs/:id/publish` | Admin | Unpublish / republish anytime |
| GET | `/stats` | Admin | Platform stats, fees collected/due, commission |

## 🔐 Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Player | `player01@turfnest.demo` | `Player@123` |
| Owner | `owner01@turfnest.demo` | `Owner@123` |
| Admin | `admin@turfnest.demo` | `Admin@123` |

> Demo admin is seeded for dashboard checking. A real admin can also be seeded from `ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD` env names only. Nobody can self-register as admin.

## 🧰 Tech stack

| Layer | Technology |
| --- | --- |
| Runtime | Node.js ≥ 18 · Express 4 |
| Language | TypeScript (strict) — zero JS app files |
| Database | MongoDB (native driver) |
| Auth | JWT · bcrypt · Google OAuth (server-side exchange) |
| Payments | Stripe sandbox PaymentIntents (no webhook) |
| Validation | Zod |
| Security | Helmet · CORS allow-list · role middleware |
| Uploads | Multer → ImgBB |
| Hosting | Vercel (serverless) |

## 🏗️ Architecture

```mermaid
flowchart LR
    C[Next.js Client] -->|REST + JWT| API[Express API<br/>turfnest-server]
    API --> MW[verifyToken → role middleware]
    MW --> R[Routes: auth · turfs · bookings<br/>payments · reviews · admin · stats]
    R --> DB[(MongoDB)]
    R -->|Create + verify PaymentIntent| ST[Stripe]
    R --> IMG[ImgBB]
    R --> G[Google OAuth]
    R --> N[Notifications]
```

**Booking flow:** player books → slot held → embedded card form on client → server creates PaymentIntent → server verifies with Stripe → booking paid (`TRF-XXXXXX`) → owner approves → completed → review.

**Publish flow:** owner creates turf (pending) → pays that turf's ৳100,000 fee → server verifies → admin manually approves → turf public. Admin can unpublish at any moment.

## ⚙️ Local setup

```bash
npm install
cp .env.example .env   # fill in the names below
npm run dev            # tsx watch (development)
npm run build          # tsc -> dist/
npm start              # node dist/index.js
npm run typecheck      # tsc --noEmit
```

### Environment variables (names only)

| Variable | Purpose |
| --- | --- |
| `PORT` | Server port |
| `NODE_ENV` | `development` / `production` |
| `CLIENT_URL` | Allowed client origin(s) for CORS + OAuth redirect |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | JWT signing secret |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth (server-side exchange) |
| `STRIPE_SECRET_KEY` | Stripe secret key (sandbox) |
| `IMGBB_API_KEY` | ImgBB upload key |
| `ADMIN_NAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Real admin seed |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | Optional email |

> Never commit real values. Secrets live only in local `.env` and Vercel Environment Variables.

## 📁 Project structure

```text
src/
├── app.ts          # Express app, CORS, route mounting
├── index.ts        # Entry (local + serverless)
├── config.ts       # Env config
├── db.ts           # Lazy MongoDB connection
├── seed.ts         # Demo player/owner/admin + real admin seed
├── middleware/     # verifyToken, role guards, error handling
└── routes/         # auth, turfs, bookings, payments, reviews,
                    # notifications, admin, stats, upload
```

## 👨‍💻 Author

**Ahsan Labib Ramin** — Full-stack web developer
[GitHub](https://github.com/ahsanramin) · [LinkedIn](https://linkedin.com/in/ahsan-labib-ramin) · [Portfolio](https://ahsans-labib-ramin-portfolio.vercel.app)

<div align="center">

<img src="https://turfnest-client.vercel.app/turfnest-logo.webp" alt="TurfNest logo" width="120" />

**TurfNest — Book. Play. Repeat.** 🏟️

</div>
