import { Router } from "express";
import { col } from "../db";
import { verifyToken } from "../middleware/auth";
import type { BookingDoc, PaymentDoc, ReviewDoc, TurfDoc, UserDoc } from "../types";
import { asyncHandler, parseObjectId } from "../utils";
import { chartSeries, globalStats } from "./admin";
import { ownerPlatformFee, paidTurfIds } from "./payments";

const router = Router();

// GET /api/stats/public — homepage counters (no auth)
router.get(
  "/public",
  asyncHandler(async (_req, res) => {
    const [turfs, users, bookings, reviews] = await Promise.all([
      col<TurfDoc>("turfs"), col<UserDoc>("users"),
      col<BookingDoc>("bookings"), col<ReviewDoc>("reviews"),
    ]);
    const paidIds = (await paidTurfIds()).filter((id) => /^[a-f\d]{24}$/i.test(id)).map((id) => parseObjectId(id));
    const publicFilter = { status: "approved" as const, _id: { $in: paidIds } };
    const [totalTurfs, totalPlayers, totalOwners, totalBookings, totalReviews, areas, sports, ratingAgg] =
      await Promise.all([
        turfs.countDocuments(publicFilter),
        users.countDocuments({ role: "player" }),
        users.countDocuments({ role: "owner" }),
        bookings.countDocuments(),
        reviews.countDocuments(),
        turfs.distinct("area", publicFilter),
        turfs.distinct("sport", publicFilter),
        turfs.aggregate<{ avg: number }>([
          { $match: { status: "approved", reviewCount: { $gt: 0 } } },
          { $group: { _id: null, avg: { $avg: "$rating" } } },
        ]).toArray(),
      ]);
    res.json({
      success: true,
      data: {
        totalTurfs, totalPlayers, totalOwners, totalBookings, totalReviews,
        areas, sports,
        averageRating: ratingAgg[0] ? Math.round(ratingAgg[0].avg * 10) / 10 : 0,
      },
    });
  }),
);

// GET /api/stats/me — role-aware dashboard stats with a 7-day chart series
router.get(
  "/me",
  verifyToken,
  asyncHandler(async (req, res) => {
    const me = req.user!;
    const bookings = await col<BookingDoc>("bookings");
    const payments = await col<PaymentDoc>("payments");

    if (me.role === "admin") {
      return res.json({ success: true, role: me.role, data: await globalStats() });
    }

    if (me.role === "owner") {
      const turfs = await col<TurfDoc>("turfs");
      const [totalTurfs, approvedTurfs, pendingTurfs, totalBookings, pendingBookings, revenueAgg] =
        await Promise.all([
          turfs.countDocuments({ ownerId: me.id }),
          turfs.countDocuments({ ownerId: me.id, status: "approved" }),
          turfs.countDocuments({ ownerId: me.id, status: "pending" }),
          bookings.countDocuments({ ownerId: me.id }),
          bookings.countDocuments({ ownerId: me.id, status: "pending" }),
          payments.aggregate<{ total: number }>([
            { $match: { ownerId: me.id, purpose: { $nin: ["turf_fee", "owner_fee"] } } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ]).toArray(),
        ]);
      const fee = await ownerPlatformFee(me.id);
      return res.json({
        success: true, role: me.role,
        data: {
          totalTurfs, approvedTurfs, pendingTurfs, totalBookings, pendingBookings,
          totalRevenue: revenueAgg[0]?.total ?? 0,
          adminCommission: Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
          ownerNet: (revenueAgg[0]?.total ?? 0) - Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
          platformFeeDue: fee.dueAmount,
          platformFeeStatus: fee.status,
          turfFeePerTurf: fee.amount, paidTurfCount: fee.paidTurfCount,
          dueTurfCount: fee.dueTurfCount, turfCount: fee.turfCount,
          chart: await chartSeries({ ownerId: me.id }),
        },
      });
    }

    // player
    const [totalBookings, upcoming, completed, spentAgg, byStatus] = await Promise.all([
      bookings.countDocuments({ playerId: me.id }),
      bookings.countDocuments({
        playerId: me.id,
        status: { $in: ["pending", "approved"] },
        bookingDate: { $gte: new Date().toISOString().slice(0, 10) },
      }),
      bookings.countDocuments({ playerId: me.id, status: "completed" }),
      payments.aggregate<{ total: number }>([
        { $match: { playerId: me.id, purpose: { $nin: ["turf_fee", "owner_fee"] } } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]).toArray(),
      bookings.aggregate<{ _id: string; count: number }>([
        { $match: { playerId: me.id } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]).toArray(),
    ]);
    return res.json({
      success: true, role: me.role,
      data: {
        totalBookings, upcomingBookings: upcoming, completedBookings: completed,
        totalSpent: spentAgg[0]?.total ?? 0,
        bookingsByStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.count])),
        chart: await chartSeries({ playerId: me.id }),
      },
    });
  }),
);

export default router;
