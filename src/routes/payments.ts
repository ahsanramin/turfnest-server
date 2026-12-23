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

/** TurfNest money rules: every owner owes a ৳100,000 platform/onboarding
 *  fee (pending until a real paid record exists — never faked), and the
 *  admin takes 10% commission on every paid booking; owner nets 90%. */
export const OWNER_PLATFORM_FEE_BDT = 100_000;
export const ADMIN_COMMISSION_RATE = 0.10;
export const commissionOf = (amount: number) => Math.round(amount * ADMIN_COMMISSION_RATE);
export const ownerNetOf = (amount: number) => amount - commissionOf(amount);

/** Owner platform-fee state, derived only from a real verified payment record. */
export async function ownerPlatformFee(ownerId: string) {
  const payments = await col<PaymentDoc>("payments");
  const paid = await payments.findOne({ purpose: "owner_fee", ownerId, status: "paid" });
  return {
    amount: OWNER_PLATFORM_FEE_BDT,
    paid: !!paid,
    status: paid ? ("paid" as const) : ("pending" as const),
    paidAt: paid?.createdAt,
    transactionId: paid?.transactionId,
  };
}

/** Publish gate: no turf goes live until the owner's ৳100,000 fee is paid. */
export async function paidOwnerIds(): Promise<string[]> {
  const payments = await col<PaymentDoc>("payments");
  return payments.distinct("ownerId", { purpose: "owner_fee", status: "paid" });
}

export async function assertOwnerPlatformFeePaid(ownerId: string) {
  const fee = await ownerPlatformFee(ownerId);
  if (!fee.paid) {
    throw new HttpError(403,
      "Turf cannot be published: the owner has not paid the ৳100,000 TurfNest platform fee yet. " +
      "The turf stays pending until the fee is paid from Owner dashboard → Income.");
  }
  return fee;
}

/** Real fee totals for admin income (collected vs still due). */
export async function ownerFeeTotals() {
  const [payments, users] = await Promise.all([col<PaymentDoc>("payments"), col<UserDoc>("users")]);
  const [ownerCount, feeRows] = await Promise.all([
    users.countDocuments({ role: "owner" }),
    payments.find({ purpose: "owner_fee", status: "paid" }).toArray(),
  ]);
  const paidOwnerIds = new Set(feeRows.map((r) => r.ownerId));
  const collected = feeRows.reduce((s, r) => s + r.amount, 0);
  return {
    ownerCount,
    paidOwnerCount: paidOwnerIds.size,
    ownerFeesCollected: collected,
    ownerFeesDue: Math.max(0, ownerCount - paidOwnerIds.size) * OWNER_PLATFORM_FEE_BDT,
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

// GET /api/payments/owner-fee — owner: own platform-fee status
router.get("/owner-fee", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await ownerPlatformFee(req.user!.id) });
}));

// POST /api/payments/owner-fee/payment-intent — owner (embedded Elements, purpose=owner_fee)
router.post("/owner-fee/payment-intent", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  const fee = await ownerPlatformFee(req.user!.id);
  if (fee.paid) throw new HttpError(409, "Platform fee is already paid");
  const stripe = stripeClient();
  const intent = await stripe.paymentIntents.create(
    {
      amount: OWNER_PLATFORM_FEE_BDT, // BDT amount as USD cents (sandbox), server-computed
      currency: "usd",
      payment_method_types: ["card"],
      receipt_email: req.user!.email,
      description: `TurfNest owner platform fee (৳${OWNER_PLATFORM_FEE_BDT}) — ${req.user!.name}`,
      metadata: { purpose: "owner_fee", ownerId: req.user!.id, amountBdt: String(OWNER_PLATFORM_FEE_BDT) },
    },
    { idempotencyKey: `turfnest-owner-fee-${req.user!.id}-${OWNER_PLATFORM_FEE_BDT}` },
  );
  res.json({ success: true, clientSecret: intent.client_secret, paymentIntentId: intent.id,
    amount: OWNER_PLATFORM_FEE_BDT, currency: "BDT", purpose: "owner_fee" });
}));

// POST /api/payments/owner-fee/verify-intent — owner; server verifies with Stripe, idempotent
router.post("/owner-fee/verify-intent", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  const { paymentIntentId } = z.object({ paymentIntentId: z.string().min(1) }).parse(req.body);
  const stripe = stripeClient();
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  if (intent.status !== "succeeded") throw new HttpError(400, "Payment is not completed yet");
  if (intent.metadata?.purpose !== "owner_fee") throw new HttpError(400, "Payment is not an owner platform fee");
  if (intent.metadata?.ownerId !== req.user!.id) throw new HttpError(403, "This payment belongs to another owner");
  if (intent.amount !== OWNER_PLATFORM_FEE_BDT || intent.currency !== "usd" ||
      intent.amount_received !== OWNER_PLATFORM_FEE_BDT) {
    throw new HttpError(400, "Paid amount does not match the ৳100,000 platform fee");
  }
  const payments = await col<PaymentDoc>("payments");
  const existing = await payments.findOne({ transactionId: intent.id });
  if (existing) {
    return res.json({ success: true, alreadyVerified: true, payment: withId(existing),
      data: await ownerPlatformFee(req.user!.id) });
  }
  const already = await ownerPlatformFee(req.user!.id);
  if (already.paid) throw new HttpError(409, "Platform fee is already paid");
  const payment: PaymentDoc = {
    purpose: "owner_fee", bookingId: "", playerId: req.user!.id, ownerId: req.user!.id,
    turfId: "", amount: OWNER_PLATFORM_FEE_BDT, currency: "BDT",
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
        data: await ownerPlatformFee(req.user!.id) });
    }
    throw err;
  }
  const users = await col<UserDoc>("users");
  await users.updateOne({ _id: parseObjectId(req.user!.id) },
    { $set: { platformFeePaidAt: new Date(), platformFeeTransactionId: intent.id, updatedAt: new Date() } });
  await notify(req.user!.id, "Platform fee paid",
    "Your ৳100,000 TurfNest platform fee is paid. Your turfs can now be published after admin approval.",
    "payment", "/dashboard/owner/income");
  await notifyAdmins("Owner platform fee received",
    `${req.user!.name} paid the ৳100,000 platform fee.`, "payment",
    "/dashboard/admin/income", `owner-fee-paid:${intent.id}`);
  res.json({ success: true, alreadyVerified: false, payment: withId(payment),
    data: await ownerPlatformFee(req.user!.id) });
}));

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
      turfName: p.purpose === "owner_fee" ? "Owner platform fee" : turfMap.get(p.turfId)?.name,
      bookingReference: p.purpose === "owner_fee" ? "OWNER-FEE" : booking?.reference,
      reference: p.purpose === "owner_fee" ? "OWNER-FEE" : booking?.reference,
      bookingDate: booking?.bookingDate,
      startTime: booking?.startTime,
      commission: p.status === "paid" && p.purpose !== "owner_fee" ? commissionOf(p.amount) : 0,
      ownerNet: p.status === "paid" && p.purpose !== "owner_fee" ? ownerNetOf(p.amount) : 0,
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
  const paidAgg = await payments.aggregate<{ total: number; count: number }>([
    { $match: { ...filter, status: "paid", purpose: { $ne: "owner_fee" } } },
    { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]).toArray();
  const paidTotal = paidAgg[0]?.total ?? 0;
  const feeTotals = await ownerFeeTotals();
  return {
    data: await enrichPayments(rows), total, page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    summary: {
      paidTotal, paidCount: paidAgg[0]?.count ?? 0,
      adminCommission: commissionOf(paidTotal),
      ownerNet: ownerNetOf(paidTotal),
      ownerPlatformFeePerOwner: OWNER_PLATFORM_FEE_BDT,
      ownerCount: feeTotals.ownerCount,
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
