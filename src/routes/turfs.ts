import { Router, type Request } from "express";
import type { Filter } from "mongodb";
import { z } from "zod";
import { col, notify, notifyAdmins } from "../db";
import { verifyOwner, verifyToken } from "../middleware/auth";
import type { BookingDoc, TurfDoc } from "../types";
import { assertTurfFeePaid, ownerPlatformFee, paidTurfIds, turfPlatformFee, turfPlatformFees } from "./payments";
import {
  asyncHandler, escapeRegex, HttpError, minutesToTime, pagination,
  parseObjectId, publicTurf, slugify, timeToMinutes,
} from "../utils";

const router = Router();

/** Resolve a turf by ObjectId or by name slug (e.g. bashundhara-basketball-court). */
async function findTurfBySlugOrId(param: string) {
  const turfs = await col<TurfDoc>("turfs");
  if (/^[a-f\d]{24}$/i.test(param)) {
    const byId = await turfs.findOne({ _id: parseObjectId(param) });
    if (byId) return byId;
  }
  const slug = slugify(decodeURIComponent(param));
  const all = await turfs.find({}).toArray();
  return all.find((x) => slugify(x.name) === slug) || null;
}

/** Real booking count per turf (cancelled/rejected excluded). */
async function withBookingCounts<T extends TurfDoc>(rows: T[]) {
  if (!rows.length) return rows.map((t) => ({ ...publicTurf(t), bookingCount: 0 }));
  const bookings = await col<BookingDoc>("bookings");
  const agg = await bookings.aggregate<{ _id: string; count: number }>([
    { $match: { turfId: { $in: rows.map((t) => String(t._id)) }, status: { $nin: ["cancelled", "rejected"] } } },
    { $group: { _id: "$turfId", count: { $sum: 1 } } },
  ]).toArray();
  const map = new Map(agg.map((a) => [a._id, a.count]));
  return rows.map((t) => ({ ...publicTurf(t), bookingCount: map.get(String(t._id)) ?? 0 }));
}

/** Booking statuses that occupy a slot (pending only while its hold is live). */
export function activeBookingFilter(now = new Date()): Filter<BookingDoc> {
  return {
    $or: [
      { status: "approved" },
      { status: "pending", paymentStatus: "paid" },
      { status: "pending", holdExpiresAt: { $gt: now } },
    ],
  } as Filter<BookingDoc>;
}

// GET /api/turfs?search&sport&area&minPrice&maxPrice&indoorOutdoor&surface&sort&page&limit
// Public: approved turfs only. Server-side search/filter/sort/pagination.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const turfs = await col<TurfDoc>("turfs");
    const q = req.query;
    // Publish gate: only turfs whose OWN ৳100,000 fee is paid are public.
    const paidIds = (await paidTurfIds()).filter((id) => /^[a-f\d]{24}$/i.test(id)).map((id) => parseObjectId(id));
    const filter: Filter<TurfDoc> = { status: "approved", _id: { $in: paidIds } };

    if (typeof q.search === "string" && q.search.trim()) {
      const rx = new RegExp(escapeRegex(q.search.trim()), "i");
      filter.$or = [{ name: rx }, { description: rx }, { area: rx }, { address: rx }, { sport: rx }];
    }
    if (typeof q.sport === "string" && q.sport) filter.sport = new RegExp(`^${escapeRegex(q.sport)}$`, "i");
    if (typeof q.area === "string" && q.area) filter.area = new RegExp(`^${escapeRegex(q.area)}$`, "i");
    if (q.indoorOutdoor === "indoor" || q.indoorOutdoor === "outdoor") filter.indoorOutdoor = q.indoorOutdoor;
    if (typeof q.surface === "string" && q.surface) filter.surface = new RegExp(escapeRegex(q.surface), "i");
    const min = Number(q.minPrice);
    const max = Number(q.maxPrice);
    if (!Number.isNaN(min) || !Number.isNaN(max)) {
      filter.pricePerHour = {
        ...(Number.isNaN(min) ? {} : { $gte: min }),
        ...(Number.isNaN(max) ? {} : { $lte: max }),
      };
    }

    const sortMap: Record<string, Record<string, 1 | -1>> = {
      price_asc: { pricePerHour: 1 },
      price_desc: { pricePerHour: -1 },
      rating: { rating: -1, reviewCount: -1 },
      newest: { createdAt: -1 },
      name: { name: 1 },
    };
    const sort = sortMap[String(q.sort)] || { isFeatured: -1, rating: -1, createdAt: -1 };
    const { page, limit, skip } = pagination(req);

    const [data, total] = await Promise.all([
      turfs.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
      turfs.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: await withBookingCounts(data),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }),
);

// GET /api/turfs/mine — owner (must be declared before /:id)
router.get(
  "/mine",
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const turfs = await col<TurfDoc>("turfs");
    const data = await turfs
      .find({ ownerId: req.user!.id })
      .sort({ createdAt: -1 })
      .toArray();
    const [counted, fees, platformFee] = await Promise.all([
      withBookingCounts(data),
      turfPlatformFees(data.map((t) => String(t._id))),
      ownerPlatformFee(req.user!.id),
    ]);
    const withFees = counted.map((t) => ({ ...t, turfFee: fees.get(String(t._id ?? t.id)) }));
    res.json({ success: true, data: withFees, total: data.length, platformFee });
  }),
);

// GET /api/turfs/:id — public for approved; owner/admin may preview others
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const turf = await findTurfBySlugOrId(req.params.id);
    if (!turf) throw new HttpError(404, "Turf not found");
    if (turf.status !== "approved" || !(await turfPlatformFee(String(turf._id))).paid) {
      // Pending/rejected/unpublished and fee-unpaid turfs are not public.
      throw new HttpError(404, "Turf not found");
    }
    res.json({ success: true, data: (await withBookingCounts([turf]))[0] });
  }),
);

// GET /api/turfs/:id/availability?date=YYYY-MM-DD
router.get(
  "/:id/availability",
  asyncHandler(async (req, res) => {
    const date = String(req.query.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new HttpError(400, "Query ?date=YYYY-MM-DD is required");
    }
    const turf = await findTurfBySlugOrId(req.params.id);
    if (!turf) throw new HttpError(404, "Turf not found");

    const bookings = await col<BookingDoc>("bookings");
    const active = await bookings
      .find({ turfId: String(turf._id), bookingDate: date, ...activeBookingFilter() })
      .sort({ startTime: 1 })
      .toArray();

    const bookedSlots = active.map((b) => ({
      startTime: b.startTime,
      endTime: b.endTime,
      status: b.status,
      paymentStatus: b.paymentStatus,
    }));

    // Hourly grid between opening and closing for easy client rendering.
    const open = timeToMinutes(turf.openingTime || "06:00");
    const close = timeToMinutes(turf.closingTime || "23:00");
    // Past slots are unavailable too (Asia/Dhaka wall clock), matching the client.
    const dhaka = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date());
    const part = (type: string) => dhaka.find((x) => x.type === type)?.value || "00";
    const todayDhaka = `${part("year")}-${part("month")}-${part("day")}`;
    const nowMinutes = Number(part("hour")) * 60 + Number(part("minute"));
    const slots = [];
    for (let t = open; t + 60 <= close; t += 60) {
      const start = minutesToTime(t);
      const end = minutesToTime(t + 60);
      const taken = bookedSlots.some(
        (b) => timeToMinutes(b.startTime) < t + 60 && timeToMinutes(b.endTime) > t,
      );
      const past = date < todayDhaka || (date === todayDhaka && t <= nowMinutes);
      slots.push({
        startTime: start, endTime: end,
        available: !taken && !past,
        ...(past ? { reason: "past" } : taken ? { reason: "booked" } : {}),
      });
    }

    res.json({
      success: true,
      data: { turfId: String(turf._id), date, openingTime: turf.openingTime, closingTime: turf.closingTime, bookedSlots, slots },
    });
  }),
);

const turfInput = z.object({
  name: z.string().trim().min(3).optional(),
  title: z.string().trim().min(3).optional(),
  description: z.string().trim().min(10),
  sport: z.string().trim().min(2),
  area: z.string().trim().min(2),
  address: z.string().trim().min(3).optional(),
  location: z.string().trim().min(3).optional(),
  city: z.string().trim().default("Dhaka"),
  pricePerHour: z.coerce.number().positive().optional(),
  price: z.coerce.number().positive().optional(),
  indoorOutdoor: z.enum(["indoor", "outdoor"]).default("outdoor"),
  surface: z.string().trim().min(2).optional(),
  surfaceType: z.string().trim().min(2).optional(),
  size: z.string().trim().optional(),
  capacity: z.coerce.number().int().positive().optional(),
  amenities: z.array(z.string()).optional(),
  facilities: z.array(z.string()).optional(),
  images: z.array(z.string()).default([]),
  image: z.string().trim().optional(),
  openingTime: z.string().regex(/^\d{2}:\d{2}$/).default("06:00"),
  closingTime: z.string().regex(/^\d{2}:\d{2}$/).default("23:00"),
  isFeatured: z.boolean().optional(),
});

// POST /api/turfs — owner creates; always starts as "pending" for admin approval
router.post(
  "/",
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const body = turfInput.parse(req.body);
    const name = body.name || body.title;
    const pricePerHour = body.pricePerHour ?? body.price;
    if (!name) throw new HttpError(400, "name is required");
    if (!pricePerHour) throw new HttpError(400, "pricePerHour is required");
    const address = body.address || body.location;
    if (!address) throw new HttpError(400, "address is required");
    const fee = await ownerPlatformFee(req.user!.id); // summary; new turf fee is due per turf
    const images = body.images.length ? body.images : body.image ? [body.image] : [];
    const now = new Date();
    const doc: TurfDoc = {
      name, description: body.description, sport: body.sport, area: body.area,
      address, city: body.city, pricePerHour,
      indoorOutdoor: body.indoorOutdoor, surface: body.surface || body.surfaceType || "Artificial Grass",
      size: body.size, capacity: body.capacity, amenities: body.amenities || body.facilities || [],
      images, openingTime: body.openingTime, closingTime: body.closingTime,
      status: "pending", // business rule: new turfs need admin approval
      ownerId: req.user!.id, ownerName: req.user!.name, ownerEmail: req.user!.email,
      rating: 0, reviewCount: 0, isFeatured: false,
      createdAt: now, updatedAt: now,
    };
    const turfs = await col<TurfDoc>("turfs");
    const { insertedId } = await turfs.insertOne(doc);
    doc._id = insertedId;
    await notifyAdmins("New turf submitted",
      `${req.user!.name} submitted "${name}" (${body.area}). Its ৳100,000 publish fee is unpaid — cannot publish until paid.`,
      "turf", "/dashboard/admin/approvals", `turf-submitted:${doc._id}`);
    res.status(201).json({ success: true, data: publicTurf(doc), platformFee: fee,
      message: "Turf saved as pending. Pay this turf's ৳100,000 publish fee (Owner dashboard → My turfs), then an admin approves it to publish." });
  }),
);

async function loadOwnedOrAdmin(req: Request) {
  const turfs = await col<TurfDoc>("turfs");
  const turf = await turfs.findOne({ _id: parseObjectId(req.params.id) });
  if (!turf) throw new HttpError(404, "Turf not found");
  const isOwner = turf.ownerId === req.user!.id;
  if (!isOwner && req.user!.role !== "admin") {
    throw new HttpError(403, "You can only manage your own turfs");
  }
  return { turfs, turf, isOwner };
}

// PATCH /api/turfs/:id — owner (own) or admin. Only admin may change status.
router.patch(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const { turfs, turf } = await loadOwnedOrAdmin(req);
    const body = turfInput.partial().extend({
      status: z.enum(["pending", "approved", "rejected", "unpublished"]).optional(),
    }).parse(req.body);

    const set: Partial<TurfDoc> = { updatedAt: new Date() };
    if (body.name || body.title) set.name = body.name || body.title;
    if (body.description) set.description = body.description;
    if (body.sport) set.sport = body.sport;
    if (body.area) set.area = body.area;
    if (body.address || body.location) set.address = body.address || body.location;
    if (body.city) set.city = body.city;
    const price = body.pricePerHour ?? body.price;
    if (price) set.pricePerHour = price;
    if (body.indoorOutdoor) set.indoorOutdoor = body.indoorOutdoor;
    if (body.surface || body.surfaceType) set.surface = body.surface || body.surfaceType;
    if (body.size) set.size = body.size;
    if (body.capacity) set.capacity = body.capacity;
    if (body.amenities || body.facilities) set.amenities = body.amenities || body.facilities;
    if (body.images?.length) set.images = body.images;
    else if (body.image) set.images = [body.image];
    if (body.openingTime) set.openingTime = body.openingTime;
    if (body.closingTime) set.closingTime = body.closingTime;

    if (body.status) {
      if (req.user!.role !== "admin") {
        throw new HttpError(403, "Only admin can approve or reject a turf");
      }
      // Publish gate: approving requires THIS turf's own fee paid.
      if (body.status === "approved" && turf.status !== "approved") {
        await assertTurfFeePaid(turf);
      }
      set.status = body.status;
    }
    if (typeof body.isFeatured === "boolean" && req.user!.role === "admin") {
      set.isFeatured = body.isFeatured;
    }

    const updated = await turfs.findOneAndUpdate(
      { _id: turf._id },
      { $set: set },
      { returnDocument: "after" },
    );
    if (body.status && body.status !== turf.status) {
      await notify(turf.ownerId,
        body.status === "approved" ? "Turf published"
          : body.status === "unpublished" ? "Turf unpublished by admin" : "Turf rejected",
        body.status === "approved"
          ? `"${turf.name}" is approved and now live for players.`
          : body.status === "unpublished"
            ? `"${turf.name}" has been unpublished by the admin and is hidden from players until it is published again.`
            : `"${turf.name}" was rejected by the admin.`,
        "turf", "/dashboard/owner/turfs");
      await notifyAdmins(
        body.status === "approved" ? "Turf approved"
          : body.status === "unpublished" ? "Turf unpublished" : "Turf rejected",
        `"${turf.name}" is now ${body.status}.`, "turf",
        "/dashboard/admin/approvals", `turf-status:${turf._id}:${body.status}:${updated?.updatedAt?.getTime()}`);
    }
    res.json({ success: true, data: publicTurf(updated!) });
  }),
);

// DELETE /api/turfs/:id — owner (own) or admin
router.delete(
  "/:id",
  verifyToken,
  asyncHandler(async (req, res) => {
    const { turfs, turf } = await loadOwnedOrAdmin(req);
    await turfs.deleteOne({ _id: turf._id });
    res.json({ success: true, message: "Turf deleted" });
  }),
);

export default router;
