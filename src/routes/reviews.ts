import { Router } from "express";
import { z } from "zod";
import { col, notify, notifyAdmins } from "../db";
import { verifyPlayer, verifyToken } from "../middleware/auth";
import type { BookingDoc, ReviewDoc, TurfDoc } from "../types";
import { asyncHandler, HttpError, pagination, parseObjectId, withId } from "../utils";

// mergeParams so /api/turfs/:id/reviews exposes req.params.id
const router = Router({ mergeParams: true });

/**
 * POST /api/reviews { bookingId, rating, comment } — player.
 * Business rule: only a completed booking can be reviewed, exactly once.
 * The turf's rating/reviewCount are recomputed from all its reviews.
 */
router.post(
  "/",
  verifyToken,
  verifyPlayer,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        bookingId: z.string().min(1),
        rating: z.coerce.number().int().min(1).max(5),
        comment: z.string().trim().min(3).max(1000),
      })
      .parse(req.body);

    const bookings = await col<BookingDoc>("bookings");
    const booking = await bookings.findOne({ _id: parseObjectId(body.bookingId) });
    if (!booking) throw new HttpError(404, "Booking not found");
    if (booking.playerId !== req.user!.id) throw new HttpError(403, "Not your booking");
    if (booking.status !== "completed") {
      throw new HttpError(400, "You can review only after the booking is completed");
    }

    const reviews = await col<ReviewDoc>("reviews");
    if (await reviews.findOne({ bookingId: body.bookingId })) {
      throw new HttpError(409, "You already reviewed this booking");
    }

    const now = new Date();
    const doc: ReviewDoc = {
      turfId: booking.turfId,
      bookingId: body.bookingId,
      playerId: req.user!.id,
      playerName: req.user!.name,
      playerImage: req.user!.image,
      rating: body.rating,
      comment: body.comment,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await reviews.insertOne(doc);
    doc._id = insertedId;

    // Recompute turf aggregate rating.
    const agg = await reviews
      .aggregate<{ avg: number; count: number }>([
        { $match: { turfId: booking.turfId } },
        { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
      ])
      .toArray();
    const turfs = await col<TurfDoc>("turfs");
    await turfs.updateOne(
      { _id: parseObjectId(booking.turfId) },
      {
        $set: {
          rating: agg[0] ? Math.round(agg[0].avg * 10) / 10 : body.rating,
          reviewCount: agg[0]?.count ?? 1,
          updatedAt: now,
        },
      },
    );
    await notify(booking.ownerId, "New review",
      `${req.user!.name} rated your turf ${body.rating}/5.`, "review");
    const reviewedTurf = await turfs.findOne({ _id: parseObjectId(booking.turfId) });
    await notifyAdmins("New review",
      `${req.user!.name} rated ${reviewedTurf?.name || "a turf"} ${body.rating}/5.`,
      "review", "/dashboard/admin/notifications", `review-created:${doc._id}`);

    res.status(201).json({ success: true, data: withId(doc) });
  }),
);

// GET /api/reviews?turfId=... (also mounted as /api/turfs/:id/reviews in app)
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const turfId = String(req.query.turfId || req.params.id || "");
    const reviews = await col<ReviewDoc>("reviews");
    const { page, limit, skip } = pagination(req);
    // No turfId: latest real reviews across all turfs (homepage testimonials).
    const filter = turfId ? { turfId } : {};
    const [rows, total] = await Promise.all([
      reviews.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      reviews.countDocuments(filter),
    ]);
    if (!turfId && rows.length) {
      const turfs = await col<TurfDoc>("turfs");
      const names = new Map((await turfs.find({}).project({ name: 1 }).toArray()).map((t) => [String(t._id), t.name]));
      return res.json({
        success: true,
        data: rows.map((r) => ({ ...withId(r), turfName: names.get(r.turfId) || "" })),
        total, page, totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    }
    res.json({
      success: true, data: rows.map(withId), total, page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }),
);

export default router;
