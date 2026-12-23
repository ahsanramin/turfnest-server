import { Router } from "express";
import type { Filter } from "mongodb";
import { z } from "zod";
import { col, notify } from "../db";
import { verifyAdmin, verifyToken } from "../middleware/auth";
import type { BookingDoc, PaymentDoc, TurfDoc, UserDoc } from "../types";
import {
  asyncHandler, escapeRegex, HttpError, lastDays, pagination,
  parseObjectId, publicTurf, publicUser,
} from "../utils";
import { ownerFeeTotals, ownerPlatformFee } from "./payments";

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
    if (["pending", "approved", "rejected"].includes(String(req.query.status))) {
      filter.status = req.query.status as TurfDoc["status"];
    }
    const { page, limit, skip } = pagination(req);
    const [rows, total] = await Promise.all([
      turfs.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      turfs.countDocuments(filter),
    ]);
    const data = await Promise.all(rows.map(async (t) => ({
      ...publicTurf(t),
      ownerFee: await ownerPlatformFee(t.ownerId),
    })));
    res.json({
      success: true, data, total, page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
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
  const [totalUsers, players, owners, totalTurfs, approvedTurfs, pendingTurfs,
    totalBookings, revenueAgg] = await Promise.all([
    users.countDocuments(),
    users.countDocuments({ role: "player" }),
    users.countDocuments({ role: "owner" }),
    turfs.countDocuments(),
    turfs.countDocuments({ status: "approved" }),
    turfs.countDocuments({ status: "pending" }),
    bookings.countDocuments(),
    payments.aggregate<{ total: number }>([
      { $match: { purpose: { $ne: "owner_fee" } } },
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
    totalUsers, players, owners, totalTurfs, approvedTurfs, pendingTurfs,
    totalBookings,
    totalRevenue: revenueAgg[0]?.total ?? 0,
    adminCommission: Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
    ownerNet: (revenueAgg[0]?.total ?? 0) - Math.round((revenueAgg[0]?.total ?? 0) * 0.10),
    ownerPlatformFeePerOwner: 100_000,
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
