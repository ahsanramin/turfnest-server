const ENDPOINTS: Array<[string, string, string]> = [
  ["GET", "/health", "Service + database health"],
  ["GET", "/api/turfs?search&sport&area&minPrice&maxPrice&indoorOutdoor&surface&sort&page&limit", "Public turf search (server-side filter/sort/pagination)"],
  ["GET", "/api/turfs/:id", "Turf details"],
  ["GET", "/api/turfs/:id/availability?date=YYYY-MM-DD", "Booked slots + hourly availability grid"],
  ["GET", "/api/turfs/:id/reviews", "Turf reviews"],
  ["GET", "/api/stats/public", "Homepage counters"],
  ["POST", "/api/auth/register", "Register as player/owner → { token, user }"],
  ["POST", "/api/auth/login", "Email/password login → { token, user }"],
  ["POST", "/api/auth/google", "Google OAuth code exchange (server-side)"],
  ["GET / PATCH", "/api/auth/me", "Current profile"],
  ["POST", "/api/turfs", "Owner creates turf (pending approval)"],
  ["GET", "/api/turfs/mine", "Owner's turfs"],
  ["PATCH / DELETE", "/api/turfs/:id", "Owner (own) or admin; only admin sets status"],
  ["POST", "/api/bookings", "Player books a slot (15-min hold, server amount)"],
  ["GET", "/api/bookings/mine · /owner · /", "Player / owner / admin booking lists"],
  ["PATCH", "/api/bookings/:id/status", "Approve / reject / complete / cancel (role rules)"],
  ["POST", "/api/payments/payment-intent", "Stripe PaymentIntent for embedded Elements card form (sandbox)"],
  ["POST", "/api/payments/verify-intent", "Server-side PaymentIntent verification (idempotent)"],
  ["POST", "/api/payments/checkout", "Hosted checkout disabled — returns 410; pay on TurfNest payment page"],
  ["POST", "/api/payments/verify", "Server-side payment verification (idempotent)"],
  ["GET", "/api/payments/mine · /owner · /", "Player / owner / admin payments"],
  ["POST", "/api/reviews", "Review a completed booking (once)"],
  ["GET / PATCH", "/api/notifications · /:id/read · /read-all", "In-app notifications"],
  ["GET / PATCH", "/api/admin/users · /users/:id", "Admin user management (role, block)"],
  ["GET", "/api/admin/turfs?status=pending", "Admin turf approval queue"],
  ["GET", "/api/admin/stats · /api/stats/me", "Dashboard stats + 7-day chart series"],
  ["POST", "/api/upload", "Owner/admin image upload (ImgBB)"],
  ["DELETE", "/api/admin/users/:id", "Admin deletes a user (cascade; ledger kept)"],
  ["PATCH", "/api/admin/turfs/:id/publish", "Admin publish / unpublish a turf any time"],
  ["GET", "/api/payments/turf-fee/:turfId", "Per-turf ৳100,000 publish-fee status"],
  ["POST", "/api/payments/turf-fee/payment-intent · /verify-intent", "Owner pays turf publish fee (embedded card, server-verified)"],
];

export function landingHtml(): string {
  const rows = ENDPOINTS.map(
    ([m, p, d]) =>
      `<tr><td><span class="m">${m}</span></td><td><code>${p}</code></td><td>${d}</td></tr>`,
  ).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>TurfNest API — Book. Play. Repeat.</title>
<meta name="description" content="The TurfNest API — turf discovery, slot booking, verified Stripe sandbox payments and role dashboards."/>
<link rel="icon" href="/favicon.ico" sizes="any"/><link rel="icon" type="image/png" sizes="512x512" href="/icon.png"/>
<link rel="apple-touch-icon" sizes="180x180" href="/apple-icon.png"/>
<meta property="og:type" content="website"/><meta property="og:site_name" content="TurfNest"/>
<meta property="og:title" content="TurfNest API — Book. Play. Repeat."/>
<meta property="og:description" content="Turf discovery, slot booking, verified payments and role dashboards."/>
<meta property="og:url" content="https://turfnest-server.vercel.app"/>
<meta property="og:image" content="https://turfnest-server.vercel.app/turfnest-og.jpg"/>
<meta property="og:image:width" content="1200"/><meta property="og:image:height" content="630"/>
<meta property="og:image:alt" content="TurfNest logo — Book. Play. Repeat."/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="TurfNest API — Book. Play. Repeat."/>
<meta name="twitter:description" content="Turf discovery, slot booking, verified payments and role dashboards."/>
<meta name="twitter:image" content="https://turfnest-server.vercel.app/turfnest-og.jpg"/>
<style>
  *{box-sizing:border-box} body{margin:0;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#06130d;color:#e7f5ec}
  .hero{padding:72px 24px 40px;text-align:center;background:radial-gradient(900px 420px at 50% -10%,rgba(16,185,129,.35),transparent 60%),linear-gradient(180deg,#07271a,#06130d)}
  .brand{display:flex;align-items:center;justify-content:center;gap:20px;flex-wrap:wrap;margin:0 auto 26px}.logo{display:block;width:min(300px,78vw);height:auto;background:#fff;border-radius:24px;padding:10px 14px;box-shadow:0 24px 70px rgba(0,0,0,.35)}.brand-name{text-align:left;line-height:.95;font-size:clamp(48px,8vw,76px);font-weight:950;letter-spacing:-.045em;color:#fff}.brand-name span{color:#b7f34a}.brand-tag{display:block;margin-top:10px;font-size:11px;font-weight:900;letter-spacing:.34em;text-transform:uppercase;color:#bbf7d0}.footer-brand{display:flex;align-items:center;justify-content:center;gap:16px;flex-wrap:wrap;margin-bottom:16px}.footer-brand img{width:150px;height:auto;background:#fff;border-radius:16px;padding:6px 8px}.footer-name{text-align:left;line-height:1;font-size:42px;font-weight:950;letter-spacing:-.04em;color:#fff}.footer-name span{color:#b7f34a}.footer-tag{display:block;margin-top:7px;font-size:9px;font-weight:900;letter-spacing:.32em;text-transform:uppercase;color:#bbf7d0} .badge{display:inline-block;padding:6px 14px;border:1px solid rgba(52,211,153,.5);border-radius:999px;color:#6ee7b7;font-size:13px;letter-spacing:.08em;text-transform:uppercase}
  h1{font-size:clamp(40px,7vw,72px);margin:18px 0 8px;line-height:1.02} h1 span{color:#34d399}
  .sub{color:#a7c9b4;max-width:640px;margin:0 auto;font-size:17px;line-height:1.6}
  .cta{margin-top:28px;display:flex;gap:12px;justify-content:center;flex-wrap:wrap}
  .cta a{padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:600}
  .primary{background:#10b981;color:#04120b}.ghost{border:1px solid rgba(167,201,180,.4);color:#e7f5ec}
  .wrap{max-width:1020px;margin:0 auto;padding:24px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin:24px 0}
  .card{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:20px}
  .card h3{margin:0 0 8px;color:#6ee7b7}.card p{margin:0;color:#a7c9b4;line-height:1.55;font-size:14px}
  h2{margin:40px 0 14px}
  table{width:100%;border-collapse:collapse;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.08);border-radius:16px;overflow:hidden}
  td{padding:11px 14px;border-bottom:1px solid rgba(255,255,255,.06);font-size:14px;vertical-align:top}
  tr:last-child td{border-bottom:none} code{color:#a7f3d0;word-break:break-all}
  .m{font-weight:700;color:#34d399;white-space:nowrap;font-size:12px;letter-spacing:.04em}
  footer{text-align:center;color:#7ba58b;padding:36px 24px;font-size:14px}
  .hero{perspective:1200px;overflow:hidden;position:relative}.hero:before{content:"";position:absolute;inset:auto -10% -55% -10%;height:70%;background:repeating-linear-gradient(90deg,rgba(183,243,74,.16) 0 2px,transparent 2px 90px),linear-gradient(180deg,transparent,rgba(16,185,129,.28));transform:rotateX(62deg);transform-origin:bottom;pointer-events:none}.brand,.badge,h1,.sub,.cta{position:relative;z-index:1}.logo{transform:rotateY(-7deg) rotateX(4deg);transition:.45s}.logo:hover{transform:rotateY(0) rotateX(0) translateY(-6px) scale(1.03)}.card,.stat{transform-style:preserve-3d;transition:.4s;box-shadow:0 24px 50px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.12)}.card:hover,.stat:hover{transform:translateY(-8px) rotateX(5deg) rotateY(-4deg);border-color:rgba(183,243,74,.55);box-shadow:0 38px 80px rgba(0,0,0,.4),0 0 0 1px rgba(183,243,74,.15),0 18px 50px rgba(16,185,129,.22)}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin:28px 0 4px}.stat{background:linear-gradient(145deg,rgba(16,185,129,.22),rgba(255,255,255,.04));border:1px solid rgba(183,243,74,.28);border-radius:18px;padding:22px;text-align:center}.stat b{display:block;font-size:38px;color:#b7f34a}.stat span{color:#a7c9b4;font-size:13px;letter-spacing:.08em;text-transform:uppercase}table{box-shadow:0 30px 70px rgba(0,0,0,.3)}tr{transition:.25s}tr:hover{background:rgba(16,185,129,.1)}.cta a{transition:.3s;box-shadow:0 14px 30px rgba(0,0,0,.3)}.cta a:hover{transform:translateY(-3px)}@media(prefers-reduced-motion:reduce){*{transition:none!important;transform:none!important}}
  @media(max-width:640px){td:nth-child(3){display:none}}
</style></head><body>
<section class="hero">
  <div class="brand"><img class="logo" src="/turfnest-logo.webp" alt="TurfNest — Book. Play. Repeat." width="1000" height="652"/><span class="brand-name">Turf<span>Nest</span><span class="brand-tag">Book · Play · Repeat</span></span></div>
  <span class="badge">TurfNest API · v1</span>
  <h1>Book. Play. <span>Repeat.</span></h1>
  <p class="sub">The TurfNest server — turf discovery, slot booking with a 15-minute hold,
  Stripe sandbox payments verified server-side, role-based dashboards for players,
  owners and admins. Express + TypeScript + MongoDB.</p>
  <div class="cta"><a class="primary" href="/health">Health check</a>
  <a class="ghost" href="/api/turfs">Browse turfs API</a>
  <a class="ghost" href="/api/stats/public">Public stats</a></div>
</section>
<main class="wrap">
  <div class="stats" id="stats"><div class="stat"><b id="s-turfs">—</b><span>Published turfs</span></div><div class="stat"><b id="s-bookings">—</b><span>Bookings</span></div><div class="stat"><b id="s-users">—</b><span>Users</span></div><div class="stat"><b id="s-health">…</b><span>API health</span></div></div>
  <div class="cards">
    <div class="card"><h3>JWT + Google OAuth</h3><p>Email/password (bcrypt) and server-side Google code exchange. Role and blocked status are re-read from the DB on every request.</p></div>
    <div class="card"><h3>No double-booking</h3><p>Overlap checks against approved, paid and live-hold bookings. Unpaid holds release the slot after 15 minutes.</p></div>
    <div class="card"><h3>Verified payments</h3><p>Embedded Stripe Elements card form on TurfNest with server-side PaymentIntent verification and idempotent transaction records — a forged success URL pays nothing.</p></div>
    <div class="card"><h3>Three dashboards</h3><p>Player, owner and admin stats with 7-day chart series, notifications, reviews and an admin approval queue.</p></div>
  </div>
  <h2>API reference</h2>
  <table>${rows}</table>
  <h2>Demo accounts</h2>
  <table>
    <tr><td><span class="m">PLAYER</span></td><td><code>player01@turfnest.demo</code></td><td>Password: <code>Player@123</code></td></tr>
    <tr><td><span class="m">OWNER</span></td><td><code>owner01@turfnest.demo</code></td><td>Password: <code>Owner@123</code></td></tr>
    <tr><td><span class="m">ADMIN</span></td><td><code>admin@turfnest.demo</code></td><td>Password: <code>Admin@123</code></td></tr>
  </table>
</main>
<footer><div class="footer-brand"><img src="/turfnest-logo.webp" alt="TurfNest" width="1000" height="652"/><span class="footer-name">Turf<span>Nest</span><span class="footer-tag">Book · Play · Repeat</span></span></div>TurfNest Server · Express + TypeScript + MongoDB · JWT auth · Stripe sandbox</footer>
<script>
fetch('/api/stats/public').then(r=>r.json()).then(d=>{var x=d.data||d;var set=function(id,v){if(v!==undefined&&v!==null)document.getElementById(id).textContent=v};set('s-turfs',x.totalTurfs??x.turfs);set('s-bookings',x.totalBookings??x.bookings);set('s-users',(x.totalPlayers||0)+(x.totalOwners||0)||x.totalUsers)}).catch(function(){});
fetch('/health').then(r=>r.json()).then(d=>{document.getElementById('s-health').textContent=d.status==='ok'?'● Live':'Degraded'}).catch(function(){document.getElementById('s-health').textContent='Offline'});
</script></body></html>`;
}
