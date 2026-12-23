import { Router } from "express";
import { z } from "zod";
import { col, notify, notifyAdmins } from "../db";
import { verifyAdmin, verifyOwner, verifyPlayer, verifyToken } from "../middleware/auth";
import type { BookingDoc, BookingStatus, TurfDoc, UserDoc } from "../types";
import {
  asyncHandler, HttpError, minutesToTime, pagination, parseObjectId,
  timeToMinutes, withId,
} from "../utils";
import { activeBookingFilter } from "./turfs";
import { turfPlatformFee } from "./payments";

const router = Router();
const HOLD_MINUTES = 15;
export const MAX_ADVANCE_DAYS = 30;
export const CANCEL_CUTOFF_HOURS = 24;

/** Human booking reference, e.g. TRF-8K2QX4 (no ambiguous 0/O/1/I). */
function makeReference() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return `TRF-${code}`;
}

/** Issue (once) and persist the reference for a paid/approved booking. */
export async function ensureBookingReference(booking: BookingDoc): Promise<string | undefined> {
  if (booking.reference) return booking.reference;
  const eligible = booking.paymentStatus === "paid" || ["approved", "completed"].includes(booking.status);
  if (!eligible || !booking._id) return undefined;
  const bookings = await col<BookingDoc>("bookings");
  for (let attempt = 0; attempt < 8; attempt++) {
    const reference = makeReference();
    if (await bookings.findOne({ reference })) continue;
    const updated = await bookings.findOneAndUpdate(
      { _id: booking._id, reference: { $exists: false } },
      { $set: { reference, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (updated?.reference) { booking.reference = updated.reference; return updated.reference; }
    const fresh = await bookings.findOne({ _id: booking._id });
    if (fresh?.reference) { booking.reference = fresh.reference; return fresh.reference; }
  }
  return undefined;
}

/** Slot start as an instant; booking times are Asia/Dhaka wall-clock. */
export function slotStart(bookingDate: string, startTime: string) {
  return new Date(`${bookingDate}T${startTime}:00+06:00`);
}
function dhakaToday() {
  return new Date(Date.now() + 6 * 60 * 60_000).toISOString().slice(0, 10);
}

/** Attach turf + player display fields so dashboards don't need extra calls. */
async function enrich(bookings: BookingDoc[]) {
  if (!bookings.length) return [];
  await Promise.all(bookings.map((b) => ensureBookingReference(b)));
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
  durationHours: z.coerce.number().int().min(1, "Duration must be 1-3 hours").max(3, "Duration must be 1-3 hours"),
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
    const today = dhakaToday();
    if (body.bookingDate < today) {
      throw new HttpError(400, "bookingDate cannot be in the past");
    }
    const maxDate = new Date(Date.parse(`${today}T00:00:00Z`) + MAX_ADVANCE_DAYS * 86_400_000)
      .toISOString().slice(0, 10);
    if (body.bookingDate > maxDate) {
      throw new HttpError(400, `Bookings open at most ${MAX_ADVANCE_DAYS} days ahead (up to ${maxDate})`);
    }
    if (slotStart(body.bookingDate, body.startTime).getTime() <= Date.now()) {
      throw new HttpError(400, "That slot has already started. Pick a later time.");
    }
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(body.turfId) });
    if (!turf || turf.status !== "approved" || !(await turfPlatformFee(String(turf._id))).paid) {
      throw new HttpError(404, "Turf not found or not bookable");
    }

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
    await notifyAdmins("New booking",
      `${req.user!.name} booked ${turf.name} on ${body.bookingDate} at ${body.startTime} (৳${doc.amount}).`,
      "booking", "/dashboard/admin/bookings", `booking-created:${doc._id}`);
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

// GET /api/bookings/:id — player (own), owner (own turf), or admin
router.get("/:id", verifyToken, asyncHandler(async (req, res) => {
  const bookings = await col<BookingDoc>("bookings");
  const booking = await bookings.findOne({ _id: parseObjectId(req.params.id) });
  if (!booking) throw new HttpError(404, "Booking not found");
  const me = req.user!;
  if (me.role !== "admin" && booking.playerId !== me.id && booking.ownerId !== me.id)
    throw new HttpError(403, "You cannot view this booking");
  const [enriched] = await enrich([booking]);
  res.json({ success: true, data: enriched });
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
    if (status === "cancelled" && !isAdmin) {
      const hoursLeft = (slotStart(booking.bookingDate, booking.startTime).getTime() - Date.now()) / 3_600_000;
      if (hoursLeft < CANCEL_CUTOFF_HOURS) {
        throw new HttpError(400, `Bookings cannot be cancelled within ${CANCEL_CUTOFF_HOURS} hours of the slot. Contact the turf owner or admin.`);
      }
    }

    const updated = await bookings.findOneAndUpdate(
      { _id: booking._id },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (updated && status === "approved") await ensureBookingReference(updated);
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
    if (!isAdmin) {
      await notifyAdmins(`Booking ${status}`,
        `Booking on ${booking.bookingDate} at ${booking.startTime} is now ${status}.`,
        "booking", "/dashboard/admin/bookings", `booking-status:${booking._id}:${status}:${updated?.updatedAt?.getTime()}`);
    }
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
