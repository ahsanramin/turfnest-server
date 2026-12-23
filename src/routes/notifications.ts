import { Router } from "express";
import { col } from "../db";
import { verifyToken } from "../middleware/auth";
import type { BookingDoc, NotificationDoc, PaymentDoc, ReviewDoc, TurfDoc, UserDoc } from "../types";
import { asyncHandler, HttpError, pagination, parseObjectId, withId } from "../utils";

const router = Router();
router.use(verifyToken);

/** Backfill admin notifications from real recent events (idempotent via
 *  dedupeKey, so live notifications are never duplicated). Runs when an
 *  admin opens notifications; covers events from before admin alerts. */
async function backfillAdminNotifications(adminId: string) {
  const notifications = await col<NotificationDoc>("notifications");
  const [bookings, payments, turfs, reviews, users] = await Promise.all([
    col<BookingDoc>("bookings"), col<PaymentDoc>("payments"),
    col<TurfDoc>("turfs"), col<ReviewDoc>("reviews"), col<UserDoc>("users"),
  ]);
  const [recentBookings, recentPayments, recentTurfs, recentReviews, allUsers, allTurfs] =
    await Promise.all([
      bookings.find({}).sort({ createdAt: -1 }).limit(20).toArray(),
      payments.find({ status: "paid" }).sort({ createdAt: -1 }).limit(30).toArray(),
      turfs.find({}).sort({ createdAt: -1 }).limit(20).toArray(),
      reviews.find({}).sort({ createdAt: -1 }).limit(20).toArray(),
      users.find({}).project({ name: 1 }).toArray(),
      turfs.find({}).project({ name: 1 }).toArray(),
    ]);
  const userName = new Map(allUsers.map((u) => [String(u._id), u.name]));
  const turfName = new Map(allTurfs.map((x) => [String(x._id), x.name]));
  const events: Omit<NotificationDoc, "_id" | "userId" | "isRead">[] = [];
  for (const b of recentBookings) events.push({
    title: "New booking", type: "booking", link: "/dashboard/admin/bookings",
    message: `${userName.get(b.playerId) || "A player"} booked ${turfName.get(b.turfId) || "a turf"} on ${b.bookingDate} at ${b.startTime} (৳${b.amount}).`,
    dedupeKey: `booking-created:${b._id}`, createdAt: b.createdAt,
  });
  for (const pay of recentPayments) {
    if (pay.purpose === "turf_fee" || pay.purpose === "owner_fee") events.push({
      title: "Turf publish fee received", type: "payment", link: "/dashboard/admin/approvals",
      message: `${userName.get(pay.ownerId) || "An owner"} paid the ৳100,000 publish fee${pay.turfId ? ` for ${turfName.get(pay.turfId) || "a turf"}` : ""}.`,
      dedupeKey: `turf-fee-paid:${pay.transactionId}`, createdAt: pay.createdAt,
    });
    else events.push({
      title: "Booking payment paid", type: "payment", link: "/dashboard/admin/payments",
      message: `৳${pay.amount} paid by ${userName.get(pay.playerId) || "a player"} for ${turfName.get(pay.turfId) || "a turf"}. Admin commission ৳${Math.round(pay.amount * 0.10)}.`,
      dedupeKey: `payment-paid:${pay.transactionId}`, createdAt: pay.createdAt,
    });
  }
  for (const turf of recentTurfs) {
    events.push({
      title: "New turf submitted", type: "turf", link: "/dashboard/admin/approvals",
      message: `${turf.ownerName || userName.get(turf.ownerId) || "An owner"} submitted "${turf.name}" (${turf.area}).`,
      dedupeKey: `turf-submitted:${turf._id}`, createdAt: turf.createdAt,
    });
    if (turf.status === "approved") events.push({
      title: "Turf approved", type: "turf", link: "/dashboard/admin/approvals",
      message: `"${turf.name}" is approved and live for players.`,
      dedupeKey: `turf-approved:${turf._id}`, createdAt: turf.updatedAt || turf.createdAt,
    });
  }
  for (const r of recentReviews) events.push({
    title: "New review", type: "review", link: "/dashboard/admin/notifications",
    message: `${r.playerName} rated ${turfName.get(r.turfId) || "a turf"} ${r.rating}/5.`,
    dedupeKey: `review-created:${r._id}`, createdAt: r.createdAt,
  });
  // One-time cleanup: fee alerts sent before dedupeKey existed duplicated
  // with their backfilled copies. Keep the deduped record, remove extras.
  const feeAlerts = await notifications
    .find({ userId: adminId, title: "Owner platform fee received" }).toArray();
  const byMessage = new Map<string, typeof feeAlerts>();
  for (const n of feeAlerts) byMessage.set(n.message, [...(byMessage.get(n.message) || []), n]);
  for (const group of byMessage.values()) {
    if (group.length < 2) continue;
    const keep = group.find((n) => n.dedupeKey) || group[0];
    for (const n of group) if (String(n._id) !== String(keep._id)) {
      await notifications.deleteOne({ _id: n._id });
    }
  }
  for (const e of events) {
    if (await notifications.findOne({ userId: adminId, dedupeKey: e.dedupeKey })) continue;
    await notifications.insertOne({ ...e, userId: adminId, isRead: false });
  }
}

// GET /api/notifications — mine, newest first, with unread count
router.get(
  "/",
  asyncHandler(async (req, res) => {
    if (req.user!.role === "admin") {
      try { await backfillAdminNotifications(req.user!.id); }
      catch (err) { console.error("[backfill] failed:", (err as Error).message); }
    }
    const notifications = await col<NotificationDoc>("notifications");
    const { page, limit, skip } = pagination(req);
    const filter = { userId: req.user!.id };
    const [rows, total, unread] = await Promise.all([
      notifications.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      notifications.countDocuments(filter),
      notifications.countDocuments({ ...filter, isRead: false }),
    ]);
    res.json({
      success: true, data: rows.map(withId), total, unread, page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }),
);

// PATCH /api/notifications/read-all
router.patch(
  "/read-all",
  asyncHandler(async (req, res) => {
    const notifications = await col<NotificationDoc>("notifications");
    await notifications.updateMany(
      { userId: req.user!.id, isRead: false },
      { $set: { isRead: true } },
    );
    res.json({ success: true, message: "All notifications marked as read" });
  }),
);

// PATCH /api/notifications/:id/read
router.patch(
  "/:id/read",
  asyncHandler(async (req, res) => {
    const notifications = await col<NotificationDoc>("notifications");
    const updated = await notifications.findOneAndUpdate(
      { _id: parseObjectId(req.params.id), userId: req.user!.id },
      { $set: { isRead: true } },
      { returnDocument: "after" },
    );
    if (!updated) throw new HttpError(404, "Notification not found");
    res.json({ success: true, data: withId(updated) });
  }),
);

export default router;
