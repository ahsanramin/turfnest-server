import { Router } from "express";
import { z } from "zod";
import { col, notify } from "../db";
import { verifyAdmin, verifyOwner, verifyPlayer, verifyToken } from "../middleware/auth";
import type { BookingDoc, BookingStatus, TurfDoc, UserDoc } from "../types";
import {
  asyncHandler, HttpError, minutesToTime, pagination, parseObjectId,
  timeToMinutes, withId,
} from "../utils";
import { activeBookingFilter } from "./turfs";

const router = Router();
const HOLD_MINUTES = 15;

/** Attach turf + player display fields so dashboards don't need extra calls. */
async function enrich(bookings: BookingDoc[]) {
  if (!bookings.length) return [];
  const turfs = await col<TurfDoc>("turfs");
  const users = await col<UserDoc>("users");
  const turfIds = [...new Set(bookings.map((b) => b.turfId))];
  const playerIds = [...new Set(bookings.map((b) => b.playerId))];
  const [turfDocs, playerDocs] = await Promise.all([
    turfs.find({ _id: { $in: turfIds.filter((id) => /^[a-f\d]{24}$/i.test(id)).map((id) => parseObjectId(id)) } }).toArray(),
    users.find({ _id: { $in: playerIds.filter((id) => /^[a-f\d]{24}$/i.test(id)).map((id) => parseObjectId(id)) } }).toArray(),
  ]);
  const turfMap = new Map(turfDocs.map((t) => [String(t._id), t]));
  const playerMap = new Map(playerDocs.map((u) => [String(u._id), u]));
  return bookings.map((b) => {
    const turf = turfMap.get(b.turfId);
    const player = playerMap.get(b.playerId);
    return {
      ...withId(b),
      turfName: turf?.name,
      turfImage: turf?.images?.[0],
      turfArea: turf?.area,
      sport: turf?.sport,
      playerName: player?.name,
      playerEmail: player?.email,
    };
  });
}

const createSchema = z.object({
  turfId: z.string().min(1),
  bookingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "bookingDate must be YYYY-MM-DD"),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, "startTime must be HH:mm"),
  durationHours: z.coerce.number().min(1).max(12),
  phone: z.string().trim().min(6, "Phone is required"),
  teamName: z.string().trim().optional(),
});

/**
 * POST /api/bookings — player only.
 * Amount is computed on the server from the turf price (client-sent amounts
 * are ignored). Overlap is checked against active bookings: approved, paid
 * pending, or unpaid pending still inside its 15-minute hold. An unpaid
 * pending booking therefore reserves the slot briefly while the player pays,
 * then releases it automatically if payment never completes.
 */
router.post(
  "/",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const body = createSchema.parse(req.body);
    if (body.bookingDate < new Date().toISOString().slice(0, 10)) {
      throw new HttpError(400, "bookingDate cannot be in the past");
    }
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(body.turfId) });
    if (!turf || turf.status !== "approved") throw new HttpError(404, "Turf not found or not bookable");

    const start = timeToMinutes(body.startTime);
    const end = start + body.durationHours * 60;
    if (end > 24 * 60) throw new HttpError(400, "Booking cannot cross midnight");
    const open = timeToMinutes(turf.openingTime || "06:00");
    const close = timeToMinutes(turf.closingTime || "23:00");
    if (start < open || end > close) {
      throw new HttpError(400, `Turf is open ${turf.openingTime}–${turf.closingTime}`);
    }
    const endTime = minutesToTime(end);

    const bookings = await col<BookingDoc>("bookings");
    const clash = await bookings.findOne({
      turfId: String(turf._id),
      bookingDate: body.bookingDate,
      ...activeBookingFilter(),
      startTime: { $lt: endTime },
      endTime: { $gt: body.startTime },
    });
    if (clash) throw new HttpError(409, "This slot is already booked. Pick another time.");

    const now = new Date();
    const doc: BookingDoc = {
      turfId: String(turf._id),
      playerId: req.user!.id,
      ownerId: turf.ownerId,
      bookingDate: body.bookingDate,
      startTime: body.startTime,
      endTime,
      durationHours: body.durationHours,
      amount: Math.round(turf.pricePerHour * body.durationHours),
      phone: body.phone,
      teamName: body.teamName,
      status: "pending",
      paymentStatus: "unpaid",
      holdExpiresAt: new Date(now.getTime() + HOLD_MINUTES * 60_000),
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await bookings.insertOne(doc);
    doc._id = insertedId;

    await notify(
      turf.ownerId,
      "New booking request",
      `${req.user!.name} booked ${turf.name} on ${body.bookingDate} at ${body.startTime}.`,
      "booking",
      "/dashboard/owner/bookings",
    );
    const [enriched] = await enrich([doc]);
    res.status(201).json({ success: true, data: enriched });
  }),
);

async function listBookings(filter: Record<string, unknown>, req: Parameters<typeof pagination>[0]) {
  const bookings = await col<BookingDoc>("bookings");
  const { page, limit, skip } = pagination(req);
  const [rows, total] = await Promise.all([
    bookings.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    bookings.countDocuments(filter),
  ]);
  return { data: await enrich(rows), total, page, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

// GET /api/bookings/mine — player
router.get("/mine", verifyToken, verifyPlayer, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await listBookings({ playerId: req.user!.id }, req)) });
}));

// GET /api/bookings/owner — owner sees bookings on their turfs
router.get("/owner", verifyToken, verifyOwner, asyncHandler(async (req, res) => {
  res.json({ success: true, ...(await listBookings({ ownerId: req.user!.id }, req)) });
}));

// GET /api/bookings — admin, optional ?status=
router.get("/", verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (typeof req.query.status === "string" && req.query.status) filter.status = req.query.status;
  res.json({ success: true, ...(await listBookings(filter, req)) });
}));

const TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  pending: ["approved", "rejected", "cancelled"],
  approved: ["completed", "cancelled", "rejected"],
  rejected: [],
  completed: [],
  cancelled: [],
};

// PATCH /api/bookings/:id/status { status }
router.patch(
  "/:id/status",
  verifyToken,
  asyncHandler(async (req, res) => {
    const { status } = z
      .object({ status: z.enum(["approved", "rejected", "completed", "cancelled"]) })
      .parse(req.body);
    const bookings = await col<BookingDoc>("bookings");
    const booking = await bookings.findOne({ _id: parseObjectId(req.params.id) });
    if (!booking) throw new HttpError(404, "Booking not found");

    const me = req.user!;
    const isAdmin = me.role === "admin";
    const isOwner = me.role === "owner" && booking.ownerId === me.id;
    const isPlayer = me.role === "player" && booking.playerId === me.id;

    if (!isAdmin && !isOwner && !isPlayer) {
      throw new HttpError(403, "You cannot change this booking");
    }
    if (isPlayer && !isAdmin && status !== "cancelled") {
      throw new HttpError(403, "Players can only cancel their booking");
    }
    if (isOwner && !isAdmin && status === "cancelled") {
      throw new HttpError(403, "Owners reject a booking instead of cancelling it");
    }
    if (!TRANSITIONS[booking.status].includes(status)) {
      throw new HttpError(400, `Cannot move a ${booking.status} booking to ${status}`);
    }

    const updated = await bookings.findOneAndUpdate(
      { _id: booking._id },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    const [enriched] = await enrich([updated!]);

    // Notify the other party.
    const notifyUser = isPlayer ? booking.ownerId : booking.playerId;
    await notify(
      notifyUser,
      `Booking ${status}`,
      `Booking on ${booking.bookingDate} at ${booking.startTime} is now ${status}.`,
      "booking",
      isPlayer ? "/dashboard/owner/bookings" : "/dashboard/player/bookings",
    );
    res.json({ success: true, data: enriched });
  }),
);

// DELETE /api/bookings/:id — player may delete own pending/cancelled; admin any
router.delete(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const bookings = await col<BookingDoc>("bookings");
    const booking = await bookings.findOne({ _id: parseObjectId(req.params.id) });
    if (!booking) throw new HttpError(404, "Booking not found");
    const me = req.user!;
    if (me.role !== "admin") {
      if (booking.playerId !== me.id) throw new HttpError(403, "You can only delete your own bookings");
      if (!["pending", "cancelled"].includes(booking.status)) {
        throw new HttpError(400, "Only pending or cancelled bookings can be deleted");
      }
      if (booking.paymentStatus === "paid") {
        throw new HttpError(400, "Paid bookings cannot be deleted");
      }
    }
    await bookings.deleteOne({ _id: booking._id });
    res.json({ success: true, message: "Booking deleted" });
  }),
);

export default router;
