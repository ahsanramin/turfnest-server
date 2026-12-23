import { Router } from "express";
import Stripe from "stripe";
import { z } from "zod";
import { config } from "../config";
import { col, notify } from "../db";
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
 * Fallback flow: POST /checkout (hosted) + POST /verify, used only when
 * the client has no publishable key configured. A forged success URL
 * alone can never mark a booking paid. No webhook in either flow.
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

// POST /api/payments/checkout { bookingId } — player
router.post(
  "/checkout",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const { bookingId } = z.object({ bookingId: z.string().min(1) }).parse(req.body);
    const stripe = stripeClient();
    const bookings = await col<BookingDoc>("bookings");
    const booking = await bookings.findOne({ _id: parseObjectId(bookingId) });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.playerId !== req.user!.id) throw new HttpError(403, "Not your booking");
    if (["cancelled", "rejected"].includes(booking.status)) {
      throw new HttpError(400, `A ${booking.status} booking cannot be paid`);
    }
    if (booking.paymentStatus === "paid") throw new HttpError(409, "Booking is already paid");

    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(booking.turfId) });

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      customer_email: req.user!.email,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: booking.amount, // BDT amount as USD cents (sandbox)
            product_data: {
              name: `${turf?.name || "Turf"} — ${booking.bookingDate} ${booking.startTime}`,
              description: `${booking.durationHours} hour(s) turf booking (৳${booking.amount})`,
            },
          },
        },
      ],
      metadata: {
        bookingId: String(booking._id),
        playerId: req.user!.id,
        amountBdt: String(booking.amount),
      },
      success_url: `${config.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${config.clientUrl}/dashboard/player/bookings`,
    });

    res.json({ success: true, url: session.url, sessionId: session.id });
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
      turfName: turfMap.get(p.turfId)?.name,
      bookingReference: booking?.reference,
      reference: booking?.reference,
      bookingDate: booking?.bookingDate,
      startTime: booking?.startTime,
      commission: p.status === "paid" ? commissionOf(p.amount) : 0,
      ownerNet: p.status === "paid" ? ownerNetOf(p.amount) : 0,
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
    { $match: { ...filter, status: "paid" } },
    { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
  ]).toArray();
  const paidTotal = paidAgg[0]?.total ?? 0;
  const users = await col<UserDoc>("users");
  const ownerCount = await users.countDocuments({ role: "owner" });
  return {
    data: await enrichPayments(rows), total, page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    summary: {
      paidTotal, paidCount: paidAgg[0]?.count ?? 0,
      adminCommission: commissionOf(paidTotal),
      ownerNet: ownerNetOf(paidTotal),
      ownerPlatformFeePerOwner: OWNER_PLATFORM_FEE_BDT,
      ownerCount,
      ownerFeesDue: ownerCount * OWNER_PLATFORM_FEE_BDT,
      ownerFeeStatus: "pending",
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
