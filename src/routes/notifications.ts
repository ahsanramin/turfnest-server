import { Router } from "express";
import { col } from "../db";
import { verifyToken } from "../middleware/auth";
import type { NotificationDoc } from "../types";
import { asyncHandler, HttpError, pagination, parseObjectId, withId } from "../utils";

const router = Router();
router.use(verifyToken);

// GET /api/notifications — mine, newest first, with unread count
router.get(
  "/",
  asyncHandler(async (req, res) => {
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
