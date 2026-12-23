import { Router } from "express";
import type { Filter } from "mongodb";
import { z } from "zod";
import { col, notify, notifyAdmins } from "../db";
import { verifyAdmin, verifyToken } from "../middleware/auth";
import type { BookingDoc, PaymentDoc, TurfDoc, UserDoc } from "../types";
import {
  asyncHandler, escapeRegex, HttpError, lastDays, pagination,
  parseObjectId, publicTurf, publicUser,
} from "../utils";
import { assertTurfFeePaid, ownerFeeTotals, turfPlatformFee } from "./payments";

const router = Router();
router.use(verifyToken, verifyAdmin);

// GET /api/admin/users?search&role&page&limit
router.get(
  "/users",
  asyncHandler(async (req, res) => {
    const users = await col<UserDoc>("users");
    const filter: Filter<UserDoc> = {};
    if (typeof req.query.search === "string" && req.query.search.trim()) {
      const rx = new RegExp(escapeRegex(req.query.search.trim()), "i");
      filter.$or = [{ name: rx }, { email: rx }];
    }
    if (["player", "owner", "admin"].includes(String(req.query.role))) {
      filter.role = req.query.role as UserDoc["role"];
    }
    const { page, limit, skip } = pagination(req);
    const [rows, total] = await Promise.all([
      users.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      users.countDocuments(filter),
    ]);
    res.json({
      success: true, data: rows.map(publicUser), total, page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }),
);

// PATCH /api/admin/users/:id { role?, isBlocked? }
router.patch(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        role: z.enum(["player", "owner", "admin"]).optional(),
        isBlocked: z.boolean().optional(),
      })
      .refine((b) => b.role !== undefined || b.isBlocked !== undefined, "Nothing to update")
      .parse(req.body);
    if (req.params.id === req.user!.id) {
      throw new HttpError(400, "You cannot change your own role or block yourself");
    }
    const users = await col<UserDoc>("users");
    const updated = await users.findOneAndUpdate(
      { _id: parseObjectId(req.params.id) },
      { $set: { ...body, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) throw new HttpError(404, "User not found");
    if (body.role) {
      await notify(String(updated._id), "Role updated",
        `Your TurfNest role is now ${body.role}.`, "account");
    }
    res.json({ success: true, user: publicUser(updated) });
  }),
);

// GET /api/admin/turfs?status= — approval queue (pending by default view in UI)
router.get(
  "/turfs",
  asyncHandler(async (req, res) => {
    const turfs = await col<TurfDoc>("turfs");
    const filter: Filter<TurfDoc> = {};
    if (["pending", "approved", "rejected", "unpublished"].includes(String(req.query.status))) {
      filter.status = req.query.status as TurfDoc["status"];
    }
    const { page, limit, skip } = pagination(req);
    const [rows, total] = await Promise.all([
      turfs.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      turfs.countDocuments(filter),
    ]);
    const data = await Promise.all(rows.map(async (t) => ({
      ...publicTurf(t),
      turfFee: await turfPlatformFee(String(t._id)),
      ownerFee: await turfPlatformFee(String(t._id)), // legacy alias
    })));
    res.json({
      success: true, data, total, page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }),
);

// PATCH /api/admin/turfs/:id/publish { published: boolean }
// Admin may unpublish a live (approved) turf at any moment, and republish it
// later. Unpublished turfs are hidden from public listing/detail/booking.
// Republishing still requires the owner's ৳100,000 platform fee paid.
router.patch(
  "/turfs/:id/publish",
  asyncHandler(async (req, res) => {
    const { published } = z.object({ published: z.boolean() }).parse(req.body);
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(req.params.id) });
    if (!turf) throw new HttpError(404, "Turf not found");
    if (published) {
      if (turf.status === "approved") {
        return res.json({ success: true, data: publicTurf(turf), message: "Turf is already published" });
      }
      if (turf.status !== "unpublished") {
        throw new HttpError(400, `A ${turf.status} turf cannot be published directly — approve it from Turf approvals first`);
      }
      await assertTurfFeePaid(turf);
    } else if (turf.status !== "approved") {
      throw new HttpError(400, `Only a published turf can be unpublished (current status: ${turf.status})`);
    }
    const status: TurfDoc["status"] = published ? "approved" : "unpublished";
    const updated = await turfs.findOneAndUpdate(
      { _id: turf._id },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    await notify(turf.ownerId,
      published ? "Turf published again" : "Turf unpublished by admin",
      published
        ? `"${turf.name}" is live again for players.`
        : `"${turf.name}" has been unpublished by the admin and is hidden from players until it is published again.`,
      "turf", "/dashboard/owner/turfs");
    await notifyAdmins(published ? "Turf republished" : "Turf unpublished",
      `"${turf.name}" is now ${status}.`, "turf",
      "/dashboard/admin/approvals", `turf-status:${turf._id}:${status}:${updated?.updatedAt?.getTime()}`);
    res.json({ success: true, data: publicTurf(updated!),
      message: published ? "Turf published" : "Turf unpublished" });
  }),
);

/** 7-day bookings + revenue series for dashboard charts. */
export async function chartSeries(filter: Filter<BookingDoc>) {
  const days = lastDays(7);
  const bookings = await col<BookingDoc>("bookings");
  const rows = await bookings
    .aggregate<{ _id: string; bookings: number; revenue: number }>([
      { $match: { ...filter, bookingDate: { $in: days } } },
      {
        $group: {
          _id: "$bookingDate",
          bookings: { $sum: 1 },
          revenue: {
            $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
          },
        },
      },
    ])
    .toArray();
  const map = new Map(rows.map((r) => [r._id, r]));
  return days.map((date) => ({
    date,
    bookings: map.get(date)?.bookings ?? 0,
    revenue: map.get(date)?.revenue ?? 0,
  }));
}

export async function globalStats() {
  const [users, turfs, bookings, payments] = await Promise.all([
    col<UserDoc>("users"), col<TurfDoc>("turfs"),
    col<BookingDoc>("bookings"), col<PaymentDoc>("payments"),
  ]);
  const [totalUsers, players, owners, totalTurfs, approvedTurfs, pendingTurfs, unpublishedTurfs,
    totalBookings, revenueAgg] = await Promise.all([
    users.countDocuments(),
    users.countDocuments({ role: "player" }),
    users.countDocuments({ role: "owner" }),
    turfs.countDocuments(),
    turfs.countDocuments({ status: "approved" }),
    turfs.countDocuments({ status: "pending" }),
    turfs.countDocuments({ status: "unpublished" }),
    bookings.countDocuments(),
    payments.aggregate<{ total: number }>([
      { $match: { purpose: { $nin: ["turf_fee", "owner_fee"] } } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]).toArray(),
  ]);
  const byStatus = await bookings
    .aggregate<{ _id: string; count: number }>([
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ])
    .toArray();
  const feeTotals = await ownerFeeTotals();
  return {
    totalUsers, players, owners, totalTurfs, approvedTurfs, pendingTurfs, unpublishedTurfs,
    totalBookings,
    totalRevenue: revenueAgg[0]?.total ?? 0,
    adminCommission: Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
    ownerNet: (revenueAgg[0]?.total ?? 0) - Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
    turfPublishFeePerTurf: 100_000,
    ownerPlatformFeePerOwner: 100_000,
    paidTurfCount: feeTotals.paidTurfCount,
    dueTurfCount: feeTotals.dueTurfCount,
    turfFeesCollected: feeTotals.turfFeesCollected,
    turfFeesDue: feeTotals.turfFeesDue,
    paidOwnerCount: feeTotals.paidOwnerCount,
    ownerFeesCollected: feeTotals.ownerFeesCollected,
    ownerFeesDue: feeTotals.ownerFeesDue,
    ownerFeeStatus: feeTotals.ownerFeesDue === 0 ? "paid" : "pending",
    totalAdminIncome: Math.round((revenueAgg[0]?.total ?? 0) * 0.10) + feeTotals.ownerFeesCollected,
    bookingsByStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.count])),
    chart: await chartSeries({}),
  };
}

// GET /api/admin/stats
router.get(
  "/stats",
  asyncHandler(async (_req, res) => {
    res.json({ success: true, data: await globalStats() });
  }),
);

export default router;
