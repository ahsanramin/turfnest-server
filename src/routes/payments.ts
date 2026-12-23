import { Router } from "express";
import Stripe from "stripe";
import { z } from "zod";
import { config } from "../config";
import { col, notify, notifyAdmins } from "../db";
import { verifyAdmin, verifyOwner, verifyPlayer, verifyToken } from "../middleware/auth";
import type { BookingDoc, PaymentDoc, TurfDoc, UserDoc } from "../types";
import { asyncHandler, HttpError, pagination, parseObjectId, withId } from "../utils";
import { ensureBookingReference } from "./bookings";

const router = Router();

/** TurfNest money rules: EVERY turf has its own ৳100,000 publish fee.
 *  No turf is published until that turf's fee is paid (real verified
 *  payment record only — never faked) AND an admin approves it. Legacy
 *  per-owner "owner_fee" payments are credited to one turf of that owner.
 *  Admin also takes 10% commission on paid bookings; owner nets 90%. */
export const TURF_PUBLISH_FEE_BDT = 100_000;
export const OWNER_PLATFORM_FEE_BDT = TURF_PUBLISH_FEE_BDT; // legacy alias
export const FEE_PURPOSES = ["turf_fee", "owner_fee"] as const;
export const ADMIN_COMMISSION_RATE = 0.10;
export const commissionOf = (amount: number) => Math.round(amount * ADMIN_COMMISSION_RATE);
export const ownerNetOf = (amount: number) => amount - commissionOf(amount);

/** Legacy per-owner fees (turfId="") are credited to that owner's first
 *  turf (oldest), so owners are never double-charged for that turf. */
export async function legacyCreditedTurfIds(): Promise<Map<string, PaymentDoc>> {
  // Batched: exactly 2 queries total (was 1 + one per legacy payment, which
  // made every fee-aware list take seconds — Atlas round-trips add up).
  const [payments, turfs] = await Promise.all([col<PaymentDoc>("payments"), col<TurfDoc>("turfs")]);
  const [legacy, all] = await Promise.all([
    payments.find({ purpose: "owner_fee", status: "paid", $or: [{ turfId: "" }, { turfId: { $exists: false } }] }).toArray(),
    turfs.find({}).sort({ createdAt: 1 }).project({ _id: 1, ownerId: 1 }).toArray(),
  ]);
  const credited = new Map<string, PaymentDoc>();
  const leftover: PaymentDoc[] = [];
  const firstByOwner = new Map<string, string>();
  for (const t of all) if (!firstByOwner.has(t.ownerId)) firstByOwner.set(t.ownerId, String(t._id));
  for (const pay of legacy) {
    const firstId = firstByOwner.get(pay.ownerId);
    if (firstId && !credited.has(firstId)) credited.set(firstId, pay);
    else leftover.push(pay); // e.g. an owner with no turf yet
  }
  // Leftover legacy fees credit the oldest still-uncredited turfs, so the
  // total stays exactly ৳100,000 × number of turfs (never double-charged).
  for (const pay of leftover) {
    const next = all.find((x) => !credited.has(String(x._id)));
    if (next) credited.set(String(next._id), pay);
  }
  return credited;
}

export interface TurfFeeState {
  amount: number; turfId: string; paid: boolean;
  status: "paid" | "pending"; paidAt?: Date; transactionId?: string;
}

/** Fee state for many turfs in 3 queries total (no per-turf N+1). */
export async function turfPlatformFees(turfIds: string[]): Promise<Map<string, TurfFeeState>> {
  const payments = await col<PaymentDoc>("payments");
  const [direct, credited] = await Promise.all([
    payments.find({
      purpose: { $in: [...FEE_PURPOSES] }, status: "paid", turfId: { $in: turfIds },
    }).toArray(),
    legacyCreditedTurfIds(),
  ]);
  const byTurf = new Map<string, PaymentDoc>();
  for (const p of direct) if (p.turfId && !byTurf.has(p.turfId)) byTurf.set(p.turfId, p);
  return new Map(turfIds.map((turfId) => {
    const paid = byTurf.get(turfId) || credited.get(turfId);
    return [turfId, {
      amount: TURF_PUBLISH_FEE_BDT, turfId, paid: !!paid,
      status: paid ? ("paid" as const) : ("pending" as const),
      paidAt: paid?.createdAt, transactionId: paid?.transactionId,
    }];
  }));
}

/** One turf's publish-fee state, from a real verified payment for that turf. */
export async function turfPlatformFee(turfId: string) {
  const payments = await col<PaymentDoc>("payments");
  const paid = await payments.findOne({
    purpose: { $in: [...FEE_PURPOSES] }, turfId, status: "paid",
  }) || (await legacyCreditedTurfIds()).get(turfId);
  return {
    amount: TURF_PUBLISH_FEE_BDT, turfId,
    paid: !!paid,
    status: paid ? ("paid" as const) : ("pending" as const),
    paidAt: paid?.createdAt, transactionId: paid?.transactionId,
  };
}

/** Owner summary across all their turfs (per-turf fees). */
export async function ownerPlatformFee(ownerId: string) {
  const [turfs, payments] = await Promise.all([col<TurfDoc>("turfs"), col<PaymentDoc>("payments")]);
  const mine = await turfs.find({ ownerId }).toArray();
  const feeRows = await payments.find({
    purpose: { $in: [...FEE_PURPOSES] }, ownerId, status: "paid",
  }).toArray();
  const paidIds = new Set(feeRows.map((r) => r.turfId).filter(Boolean));
  for (const id of (await legacyCreditedTurfIds()).keys()) paidIds.add(id);
  const paidTurfCount = mine.filter((x) => paidIds.has(String(x._id))).length;
  const dueTurfCount = mine.length - paidTurfCount;
  return {
    amount: TURF_PUBLISH_FEE_BDT, // per turf
    turfCount: mine.length, paidTurfCount, dueTurfCount,
    dueAmount: dueTurfCount * TURF_PUBLISH_FEE_BDT,
    collectedAmount: paidTurfCount * TURF_PUBLISH_FEE_BDT,
    paid: mine.length > 0 && dueTurfCount === 0,
    status: mine.length > 0 && dueTurfCount === 0 ? ("paid" as const) : ("pending" as const),
  };
}

/** Publish gate: only turfs whose own fee is paid may be public. */
export async function paidTurfIds(): Promise<string[]> {
  const payments = await col<PaymentDoc>("payments");
  const ids = await payments.distinct("turfId", {
    purpose: { $in: [...FEE_PURPOSES] }, status: "paid",
  });
  const credited = await legacyCreditedTurfIds();
  return [...new Set([...ids.filter(Boolean), ...credited.keys()])];
}

export async function assertTurfFeePaid(turf: TurfDoc) {
  const fee = await turfPlatformFee(String(turf._id));
  if (!fee.paid) {
    throw new HttpError(403,
      `Turf cannot be published: the ৳100,000 publish fee for "${turf.name}" is not paid yet. ` +
      "Each turf has its own fee — the owner pays it from Owner dashboard → My turfs.");
  }
  return fee;
}

/** Real per-turf fee totals for admin income (collected vs still due). */
export async function ownerFeeTotals() {
  const [payments, users, turfs] = await Promise.all([
    col<PaymentDoc>("payments"), col<UserDoc>("users"), col<TurfDoc>("turfs")]);
  const [ownerCount, totalTurfs, feeRows] = await Promise.all([
    users.countDocuments({ role: "owner" }),
    turfs.countDocuments(),
    payments.find({ purpose: { $in: [...FEE_PURPOSES] }, status: "paid" }).toArray(),
  ]);
  const paidTurfIdSet = new Set(feeRows.map((r) => r.turfId).filter(Boolean));
  for (const id of (await legacyCreditedTurfIds()).keys()) paidTurfIdSet.add(id);
  const collected = feeRows.reduce((s, r) => s + r.amount, 0);
  return {
    ownerCount, totalTurfs,
    paidTurfCount: paidTurfIdSet.size,
    dueTurfCount: Math.max(0, totalTurfs - paidTurfIdSet.size),
    paidOwnerCount: new Set(feeRows.map((r) => r.ownerId)).size,
    turfFeesCollected: collected,
    turfFeesDue: Math.max(0, totalTurfs - paidTurfIdSet.size) * TURF_PUBLISH_FEE_BDT,
    ownerFeesCollected: collected, // legacy aliases
    ownerFeesDue: Math.max(0, totalTurfs - paidTurfIdSet.size) * TURF_PUBLISH_FEE_BDT,
  };
}

function stripeClient(): Stripe {
  if (!config.stripeSecretKey) {
    throw new HttpError(503, "Payments are not configured. Set STRIPE_SECRET_KEY (test key).");
  }
  return new Stripe(config.stripeSecretKey);
}

/**
 * Stripe sandbox payment — no webhook.
 *
 * Booking amounts are in BDT. To keep the sandbox flow simple and avoid
 * currency-support surprises, the Checkout Session charges USD cents equal
 * to the BDT amount (e.g. ৳1500 -> $15.00). The BDT amount remains the
 * source of truth in our DB and is verified server-side on return.
 *
 * Primary flow (embedded, no redirect): POST /payment-intent creates a
 * PaymentIntent -> player pays with Stripe Elements on TurfNest's own
 * /payment/[bookingId] page (card data only inside Stripe's iframe) ->
 * client calls POST /verify-intent, and only then (after server-side
 * retrieval from Stripe) is the booking marked paid.
 * Hosted Checkout creation is DISABLED: POST /checkout returns 410 so no
 * player is ever redirected to checkout.stripe.com. POST /verify remains
 * only to settle sessions created before this change. A forged success
 * URL alone can never mark a booking paid. No webhook.
 */

async function getPayableBooking(bookingId: string, playerId: string) {
  const bookings = await col<BookingDoc>("bookings");
  const booking = await bookings.findOne({ _id: parseObjectId(bookingId) });
  if (!booking) throw new HttpError(404, "Booking not found");
  if (booking.playerId !== playerId) throw new HttpError(403, "Not your booking");
  if (["cancelled", "rejected"].includes(booking.status)) {
    throw new HttpError(400, `A ${booking.status} booking cannot be paid`);
  }
  if (booking.paymentStatus === "paid") throw new HttpError(409, "Booking is already paid");
  return booking;
}

/** Idempotently record a verified Stripe payment and mark booking paid. */
async function finalizePayment(opts: {
  transactionId: string; booking: BookingDoc; playerId: string; stripeAmount: number;
}) {
  const payments = await col<PaymentDoc>("payments");
  const bookings = await col<BookingDoc>("bookings");
  const existing = await payments.findOne({ transactionId: opts.transactionId });
  if (existing) {
    const booking = await bookings.findOne({ _id: parseObjectId(existing.bookingId) });
    return { alreadyVerified: true, payment: withId(existing), booking: booking ? withId(booking) : null };
  }
  const payment: PaymentDoc = {
    purpose: "booking",
    bookingId: String(opts.booking._id),
    playerId: opts.playerId,
    ownerId: opts.booking.ownerId,
    turfId: opts.booking.turfId,
    amount: opts.booking.amount,
    currency: "BDT",
    stripeAmount: opts.stripeAmount,
    stripeCurrency: "usd",
    transactionId: opts.transactionId,
    method: "stripe",
    status: "paid",
    createdAt: new Date(),
  };
  try {
    const { insertedId } = await payments.insertOne(payment);
    payment._id = insertedId;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const winner = await payments.findOne({ transactionId: opts.transactionId });
      const b = await bookings.findOne({ _id: opts.booking._id });
      return { alreadyVerified: true, payment: winner && withId(winner), booking: b && withId(b) };
    }
    throw err;
  }
  const updated = await bookings.findOneAndUpdate(
    { _id: opts.booking._id },
    { $set: { paymentStatus: "paid", updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (updated) await ensureBookingReference(updated);
  await notify(opts.booking.ownerId, "Payment received",
    `৳${opts.booking.amount} paid for booking on ${opts.booking.bookingDate} at ${opts.booking.startTime}.`,
    "payment", "/dashboard/owner/bookings");
  await notify(opts.playerId, "Payment successful",
    `Your booking on ${opts.booking.bookingDate} at ${opts.booking.startTime} is paid. Awaiting owner approval.`,
    "payment", "/dashboard/player/bookings");
  await notifyAdmins("Booking payment paid",
    `৳${opts.booking.amount} paid for booking on ${opts.booking.bookingDate} at ${opts.booking.startTime}. Admin commission ৳${commissionOf(opts.booking.amount)}.`,
    "payment", "/dashboard/admin/payments", `payment-paid:${opts.transactionId}`);
  return { alreadyVerified: false, payment: withId(payment), booking: updated && withId(updated) };
}

// POST /api/payments/payment-intent { bookingId } — player (embedded Elements)
router.post(
  "/payment-intent",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const { bookingId } = z.object({ bookingId: z.string().min(1) }).parse(req.body);
    const stripe = stripeClient();
    const booking = await getPayableBooking(bookingId, req.user!.id);
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(booking.turfId) });
    const intent = await stripe.paymentIntents.create(
      {
        amount: booking.amount, // BDT amount as USD cents (sandbox), server-computed
        currency: "usd",
        payment_method_types: ["card"],
        receipt_email: req.user!.email,
        description: `${turf?.name || "Turf"} — ${booking.bookingDate} ${booking.startTime} (${booking.durationHours} hour(s), ৳${booking.amount})`,
        metadata: {
          bookingId: String(booking._id),
          playerId: req.user!.id,
          amountBdt: String(booking.amount),
        },
      },
      { idempotencyKey: `turfnest-pi-${booking._id}-${booking.amount}` },
    );
    res.json({
      success: true,
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amount: booking.amount,
      currency: "BDT",
    });
  }),
);

// POST /api/payments/verify-intent { paymentIntentId } — player; idempotent
router.post(
  "/verify-intent",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const { paymentIntentId } = z.object({ paymentIntentId: z.string().min(1) }).parse(req.body);
    const stripe = stripeClient();
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (intent.status !== "succeeded") {
      throw new HttpError(400, "Payment is not completed yet");
    }
    const bookingId = intent.metadata?.bookingId;
    if (!bookingId) throw new HttpError(400, "Payment is missing booking metadata");
    if (intent.metadata?.playerId !== req.user!.id) {
      throw new HttpError(403, "This payment belongs to another player");
    }
    const bookings = await col<BookingDoc>("bookings");
    const booking = await bookings.findOne({ _id: parseObjectId(bookingId) });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (intent.amount !== booking.amount || intent.currency !== "usd" || intent.amount_received !== booking.amount) {
      throw new HttpError(400, "Paid amount does not match the booking amount");
    }
    const result = await finalizePayment({
      transactionId: intent.id, booking, playerId: req.user!.id, stripeAmount: intent.amount_received,
    });
    res.json({ success: true, ...result });
  }),
);

// GET /api/payments/owner-fee — owner: per-turf fee summary for own turfs
router.get("/owner-fee", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await ownerPlatformFee(req.user!.id) });
}));

// GET /api/payments/turf-fee/:turfId — owner: one turf's fee status
router.get("/turf-fee/:turfId", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  const turfs = await col<TurfDoc>("turfs");
  const turf = await turfs.findOne({ _id: parseObjectId(req.params.turfId) });
  if (!turf) throw new HttpError(404, "Turf not found");
  if (turf.ownerId !== req.user!.id) throw new HttpError(403, "Not your turf");
  res.json({ success: true, data: { ...(await turfPlatformFee(String(turf._id))),
    turfName: turf.name, turfStatus: turf.status } });
}));

async function ownTurfForFee(turfId: string, ownerId: string) {
  const turfs = await col<TurfDoc>("turfs");
  const turf = await turfs.findOne({ _id: parseObjectId(turfId) });
  if (!turf) throw new HttpError(404, "Turf not found");
  if (turf.ownerId !== ownerId) throw new HttpError(403, "Not your turf");
  return turf;
}

// POST /api/payments/turf-fee/payment-intent { turfId } — owner, embedded
// Elements. Each turf has its own ৳100,000 publish fee (purpose=turf_fee).
// Legacy /owner-fee/payment-intent is kept as an alias (same body).
const turfFeeIntent = asyncHandler(async (req, res) => {
  const { turfId } = z.object({ turfId: z.string().min(1) }).parse(req.body);
  const turf = await ownTurfForFee(turfId, req.user!.id);
  const fee = await turfPlatformFee(String(turf._id));
  if (fee.paid) throw new HttpError(409, `Publish fee for "${turf.name}" is already paid`);
  const stripe = stripeClient();
  const intent = await stripe.paymentIntents.create(
    {
      amount: TURF_PUBLISH_FEE_BDT, // BDT amount as USD cents (sandbox)
      currency: "usd",
      payment_method_types: ["card"],
      receipt_email: req.user!.email,
      description: `TurfNest publish fee for "${turf.name}" (৳${TURF_PUBLISH_FEE_BDT}) — ${req.user!.name}`,
      metadata: { purpose: "turf_fee", ownerId: req.user!.id,
        turfId: String(turf._id), amountBdt: String(TURF_PUBLISH_FEE_BDT) },
    },
    { idempotencyKey: `turfnest-turf-fee-${turf._id}-${TURF_PUBLISH_FEE_BDT}` },
  );
  res.json({ success: true, clientSecret: intent.client_secret, paymentIntentId: intent.id,
    amount: TURF_PUBLISH_FEE_BDT, currency: "BDT", purpose: "turf_fee", turfId: String(turf._id) });
});
router.post("/turf-fee/payment-intent", verifyToken, verifyOwner, turfFeeIntent);
router.post("/owner-fee/payment-intent", verifyToken, verifyOwner, turfFeeIntent);

// POST /api/payments/turf-fee/verify-intent — server verifies with Stripe,
// idempotent. Legacy /owner-fee/verify-intent kept as alias.
const turfFeeVerify = asyncHandler(async (req, res) => {
  const { paymentIntentId } = z.object({ paymentIntentId: z.string().min(1) }).parse(req.body);
  const stripe = stripeClient();
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  if (intent.status !== "succeeded") throw new HttpError(400, "Payment is not completed yet");
  if (!["turf_fee", "owner_fee"].includes(intent.metadata?.purpose || "")) {
    throw new HttpError(400, "Payment is not a turf publish fee");
  }
  if (intent.metadata?.ownerId !== req.user!.id) throw new HttpError(403, "This payment belongs to another owner");
  const turfId = intent.metadata?.turfId;
  if (!turfId) throw new HttpError(400, "Payment is missing turf metadata");
  const turf = await ownTurfForFee(turfId, req.user!.id);
  if (intent.amount !== TURF_PUBLISH_FEE_BDT || intent.currency !== "usd" ||
      intent.amount_received !== TURF_PUBLISH_FEE_BDT) {
    throw new HttpError(400, "Paid amount does not match the ৳100,000 per-turf publish fee");
  }
  const payments = await col<PaymentDoc>("payments");
  const existing = await payments.findOne({ transactionId: intent.id });
  if (existing) {
    return res.json({ success: true, alreadyVerified: true, payment: withId(existing),
      data: await turfPlatformFee(String(turf._id)) });
  }
  const already = await turfPlatformFee(String(turf._id));
  if (already.paid) throw new HttpError(409, `Publish fee for "${turf.name}" is already paid`);
  const payment: PaymentDoc = {
    purpose: "turf_fee", bookingId: "", playerId: req.user!.id, ownerId: req.user!.id,
    turfId: String(turf._id), amount: TURF_PUBLISH_FEE_BDT, currency: "BDT",
    stripeAmount: intent.amount_received, stripeCurrency: "usd",
    transactionId: intent.id, method: "stripe", status: "paid", createdAt: new Date(),
  };
  try {
    const { insertedId } = await payments.insertOne(payment);
    payment._id = insertedId;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      const winner = await payments.findOne({ transactionId: intent.id });
      return res.json({ success: true, alreadyVerified: true, payment: winner && withId(winner),
        data: await turfPlatformFee(String(turf._id)) });
    }
    throw err;
  }
  await notify(req.user!.id, "Turf publish fee paid",
    `The ৳100,000 publish fee for "${turf.name}" is paid. An admin can now approve and publish it.`,
    "payment", "/dashboard/owner/turfs");
  await notifyAdmins("Turf publish fee received",
    `${req.user!.name} paid the ৳100,000 publish fee for "${turf.name}". Ready for approval.`,
    "payment", "/dashboard/admin/approvals", `turf-fee-paid:${intent.id}`);
  res.json({ success: true, alreadyVerified: false, payment: withId(payment),
    data: await turfPlatformFee(String(turf._id)) });
});
router.post("/turf-fee/verify-intent", verifyToken, verifyOwner, turfFeeVerify);
router.post("/owner-fee/verify-intent", verifyToken, verifyOwner, turfFeeVerify);

// POST /api/payments/checkout — DISABLED. TurfNest payments happen only on
// our own /payment/[bookingId] page (embedded Elements). Returning 410 here
// guarantees no client build can ever redirect a player to hosted checkout.
router.post(
  "/checkout",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (_req, res) => {
    res.status(410).json({
      success: false,
      message: "Hosted checkout is disabled. Pay on the TurfNest payment page.",
    });
  }),
);

// POST /api/payments/verify { sessionId } — player; idempotent
router.post(
  "/verify",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const { sessionId } = z.object({ sessionId: z.string().min(1) }).parse(req.body);
    const stripe = stripeClient();

    const payments = await col<PaymentDoc>("payments");
    const bookings = await col<BookingDoc>("bookings");

    // Idempotency: a session can only ever create one payment record
    // (unique index on transactionId backs this up at the DB level).
    const existing = await payments.findOne({ transactionId: sessionId });
    if (existing) {
      const booking = await bookings.findOne({ _id: parseObjectId(existing.bookingId) });
      return res.json({
        success: true, alreadyVerified: true,
        payment: withId(existing), booking: booking ? withId(booking) : null,
      });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== "paid") {
      throw new HttpError(400, "Payment is not completed yet");
    }
    const bookingId = session.metadata?.bookingId;
    if (!bookingId) throw new HttpError(400, "Session is missing booking metadata");
    if (session.metadata?.playerId !== req.user!.id) {
      throw new HttpError(403, "This payment belongs to another player");
    }

    const booking = await bookings.findOne({ _id: parseObjectId(bookingId) });
    if (!booking) throw new HttpError(404, "Booking not found");
    // Amount tampering check: what Stripe collected must equal the booking.
    if (session.amount_total !== booking.amount || session.currency !== "usd") {
      throw new HttpError(400, "Paid amount does not match the booking amount");
    }

    const payment: PaymentDoc = {
      purpose: "booking",
      bookingId,
      playerId: req.user!.id,
      ownerId: booking.ownerId,
      turfId: booking.turfId,
      amount: booking.amount,
      currency: "BDT",
      stripeAmount: session.amount_total ?? booking.amount,
      stripeCurrency: "usd",
      transactionId: session.id,
      method: "stripe",
      status: "paid",
      createdAt: new Date(),
    };
    try {
      const { insertedId } = await payments.insertOne(payment);
      payment._id = insertedId;
    } catch (err) {
      // Concurrent verify raced us — the unique index won; return the winner.
      if ((err as { code?: number }).code === 11000) {
        const winner = await payments.findOne({ transactionId: sessionId });
        const b = await bookings.findOne({ _id: booking._id });
        return res.json({ success: true, alreadyVerified: true, payment: winner && withId(winner), booking: b && withId(b) });
      }
      throw err;
    }

    const updated = await bookings.findOneAndUpdate(
      { _id: booking._id },
      { $set: { paymentStatus: "paid", updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (updated) await ensureBookingReference(updated);
    await notify(booking.ownerId, "Payment received",
      `৳${booking.amount} paid for booking on ${booking.bookingDate} at ${booking.startTime}.`,
      "payment", "/dashboard/owner/bookings");
    await notify(req.user!.id, "Payment successful",
      `Your booking on ${booking.bookingDate} at ${booking.startTime} is paid. Awaiting owner approval.`,
      "payment", "/dashboard/player/bookings");
    await notifyAdmins("Booking payment paid",
      `৳${booking.amount} paid for booking on ${booking.bookingDate} at ${booking.startTime}. Admin commission ৳${commissionOf(booking.amount)}.`,
      "payment", "/dashboard/admin/payments", `payment-paid:${session.id}`);

    res.json({ success: true, payment: withId(payment), booking: updated && withId(updated) });
  }),
);

/** Attach payer/owner/turf/booking display fields so dashboards show names, not ids. */
async function enrichPayments(rows: PaymentDoc[]) {
  if (!rows.length) return [];
  const objectIds = (ids: string[]) =>
    [...new Set(ids)].filter((id) => /^[a-f\d]{24}$/i.test(id)).map((id) => parseObjectId(id));
  const [users, turfs, bookings] = await Promise.all([
    col<UserDoc>("users").then((c) =>
      c.find({ _id: { $in: objectIds(rows.flatMap((p) => [p.playerId, p.ownerId])) } }).toArray()),
    col<TurfDoc>("turfs").then((c) =>
      c.find({ _id: { $in: objectIds(rows.map((p) => p.turfId)) } }).toArray()),
    col<BookingDoc>("bookings").then((c) =>
      c.find({ _id: { $in: objectIds(rows.map((p) => p.bookingId)) } }).toArray()),
  ]);
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  const turfMap = new Map(turfs.map((t) => [String(t._id), t]));
  const bookingMap = new Map(bookings.map((b) => [String(b._id), b]));
  return rows.map((p) => {
    const payer = userMap.get(p.playerId);
    const owner = userMap.get(p.ownerId);
    const booking = bookingMap.get(p.bookingId);
    return {
      ...withId(p),
      payerName: payer?.name,
      playerName: payer?.name,
      payerEmail: payer?.email,
      playerEmail: payer?.email,
      ownerName: owner?.name,
      ownerEmail: owner?.email,
      purpose: p.purpose || "booking",
      turfName: turfMap.get(p.turfId)?.name || (p.purpose !== "booking" ? "Turf publish fee" : undefined),
      bookingReference: p.purpose === "turf_fee" || p.purpose === "owner_fee" ? "TURF-FEE" : booking?.reference,
      reference: p.purpose === "turf_fee" || p.purpose === "owner_fee" ? "TURF-FEE" : booking?.reference,
      bookingDate: booking?.bookingDate,
      startTime: booking?.startTime,
      commission: p.status === "paid" && p.purpose !== "owner_fee" && p.purpose !== "turf_fee" ? commissionOf(p.amount) : 0,
      ownerNet: p.status === "paid" && p.purpose !== "owner_fee" && p.purpose !== "turf_fee" ? ownerNetOf(p.amount) : 0,
    };
  });
}

async function listPayments(filter: Record<string, unknown>, req: Parameters<typeof pagination>[0]) {
  const payments = await col<PaymentDoc>("payments");
  const { page, limit, skip } = pagination(req);
  const [rows, total] = await Promise.all([
    payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    payments.countDocuments(filter),
  ]);
  const [paidAgg, feeAgg, feeTotals, data] = await Promise.all([
    payments.aggregate<{ total: number; count: number }>([
      { $match: { ...filter, status: "paid", purpose: { $nin: [...FEE_PURPOSES] } } },
      { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]).toArray(),
    payments.aggregate<{ total: number; count: number }>([
      { $match: { ...filter, status: "paid", purpose: { $in: [...FEE_PURPOSES] } } },
      { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]).toArray(),
    ownerFeeTotals(),
    enrichPayments(rows),
  ]);
  const paidTotal = paidAgg[0]?.total ?? 0;
  const scopedFeesCollected = feeAgg[0]?.total ?? 0;
  return {
    data, total, page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    summary: {
      paidTotal, paidCount: paidAgg[0]?.count ?? 0,
      bookingCollected: paidTotal,
      turfFeesCollectedScoped: scopedFeesCollected,
      turfFeePaidCount: feeAgg[0]?.count ?? 0,
      totalCollected: paidTotal + scopedFeesCollected,
      adminCommission: commissionOf(paidTotal),
      ownerNet: ownerNetOf(paidTotal),
      turfPublishFeePerTurf: TURF_PUBLISH_FEE_BDT,
      ownerPlatformFeePerOwner: TURF_PUBLISH_FEE_BDT,
      ownerCount: feeTotals.ownerCount,
      totalTurfs: feeTotals.totalTurfs,
      paidTurfCount: feeTotals.paidTurfCount,
      dueTurfCount: feeTotals.dueTurfCount,
      turfFeesCollected: feeTotals.turfFeesCollected,
      turfFeesDue: feeTotals.turfFeesDue,
      paidOwnerCount: feeTotals.paidOwnerCount,
      ownerFeesCollected: feeTotals.ownerFeesCollected,
      ownerFeesDue: feeTotals.ownerFeesDue,
      ownerFeeStatus: feeTotals.ownerFeesDue === 0 ? "paid" : "pending",
    },
  };
}

// GET /api/payments/mine — player
router.get("/mine", verifyToken, verifyPlayer, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await listPayments({ playerId: req.user!.id }, req)) });
}));

// GET /api/payments/owner — owner earnings
router.get("/owner", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await listPayments({ ownerId: req.user!.id }, req)) });
}));

// GET /api/payments — admin, all payments
router.get("/", verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await listPayments({}, req)) });
}));

export default router;
