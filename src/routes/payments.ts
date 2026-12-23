import { Router } from "express";
import Stripe from "stripe";
import { z } from "zod";
import { config } from "../config";
import { col, notify } from "../db";
import { verifyAdmin, verifyOwner, verifyPlayer, verifyToken } from "../middleware/auth";
import type { BookingDoc, PaymentDoc, TurfDoc } from "../types";
import { asyncHandler, HttpError, pagination, parseObjectId, withId } from "../utils";
import { ensureBookingReference } from "./bookings";

const router = Router();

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
 * Flow: POST /checkout creates a session -> player pays on Stripe ->
 * Stripe redirects to CLIENT_URL/payment/success?session_id=... ->
 * client calls POST /verify, and only then (after server-side retrieval
 * from Stripe) is the booking marked paid. A forged success URL alone
 * can never mark a booking paid.
 */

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

async function listPayments(filter: Record<string, unknown>, req: Parameters<typeof pagination>[0]) {
  const payments = await col<PaymentDoc>("payments");
  const { page, limit, skip } = pagination(req);
  const [rows, total] = await Promise.all([
    payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    payments.countDocuments(filter),
  ]);
  return { data: rows.map(withId), total, page, totalPages: Math.max(1, Math.ceil(total / limit)) };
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
