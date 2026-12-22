import { Router, type Request } from "express";
import type { Filter } from "mongodb";
import { z } from "zod";
import { col } from "../db";
import { verifyOwner, verifyToken } from "../middleware/auth";
import type { BookingDoc, TurfDoc } from "../types";
import {
  asyncHandler, escapeRegex, HttpError, minutesToTime, pagination,
  parseObjectId, publicTurf, timeToMinutes,
} from "../utils";

const router = Router();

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
    const filter: Filter<TurfDoc> = { status: "approved" };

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
      data: data.map(publicTurf),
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
    res.json({ success: true, data: data.map(publicTurf), total: data.length });
  }),
);

// GET /api/turfs/:id — public for approved; owner/admin may preview others
router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(req.params.id) });
    if (!turf) throw new HttpError(404, "Turf not found");
    if (turf.status !== "approved") {
      // Non-approved turfs are not public. (Owner/admin preview goes via /mine or admin lists.)
      throw new HttpError(404, "Turf not found");
    }
    res.json({ success: true, data: publicTurf(turf) });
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
    const turfs = await col<TurfDoc>("turfs");
    const turf = await turfs.findOne({ _id: parseObjectId(req.params.id) });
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
    const slots = [];
    for (let t = open; t + 60 <= close; t += 60) {
      const start = minutesToTime(t);
      const end = minutesToTime(t + 60);
      const taken = bookedSlots.some(
        (b) => timeToMinutes(b.startTime) < t + 60 && timeToMinutes(b.endTime) > t,
      );
      slots.push({ startTime: start, endTime: end, available: !taken });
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
  address: z.string().trim().min(3),
  city: z.string().trim().default("Dhaka"),
  pricePerHour: z.coerce.number().positive().optional(),
  price: z.coerce.number().positive().optional(),
  indoorOutdoor: z.enum(["indoor", "outdoor"]).default("outdoor"),
  surface: z.string().trim().min(2).default("Artificial Grass"),
  size: z.string().trim().optional(),
  capacity: z.coerce.number().int().positive().optional(),
  amenities: z.array(z.string()).default([]),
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
    const images = body.images.length ? body.images : body.image ? [body.image] : [];
    const now = new Date();
    const doc: TurfDoc = {
      name, description: body.description, sport: body.sport, area: body.area,
      address: body.address, city: body.city, pricePerHour,
      indoorOutdoor: body.indoorOutdoor, surface: body.surface,
      size: body.size, capacity: body.capacity, amenities: body.amenities,
      images, openingTime: body.openingTime, closingTime: body.closingTime,
      status: "pending", // business rule: new turfs need admin approval
      ownerId: req.user!.id, ownerName: req.user!.name, ownerEmail: req.user!.email,
      rating: 0, reviewCount: 0, isFeatured: false,
      createdAt: now, updatedAt: now,
    };
    const turfs = await col<TurfDoc>("turfs");
    const { insertedId } = await turfs.insertOne(doc);
    doc._id = insertedId;
    res.status(201).json({ success: true, data: publicTurf(doc) });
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
      status: z.enum(["pending", "approved", "rejected"]).optional(),
    }).parse(req.body);

    const set: Partial<TurfDoc> = { updatedAt: new Date() };
    if (body.name || body.title) set.name = body.name || body.title;
    if (body.description) set.description = body.description;
    if (body.sport) set.sport = body.sport;
    if (body.area) set.area = body.area;
    if (body.address) set.address = body.address;
    if (body.city) set.city = body.city;
    const price = body.pricePerHour ?? body.price;
    if (price) set.pricePerHour = price;
    if (body.indoorOutdoor) set.indoorOutdoor = body.indoorOutdoor;
    if (body.surface) set.surface = body.surface;
    if (body.size) set.size = body.size;
    if (body.capacity) set.capacity = body.capacity;
    if (body.amenities) set.amenities = body.amenities;
    if (body.images?.length) set.images = body.images;
    else if (body.image) set.images = [body.image];
    if (body.openingTime) set.openingTime = body.openingTime;
    if (body.closingTime) set.closingTime = body.closingTime;

    if (body.status) {
      if (req.user!.role !== "admin") {
        throw new HttpError(403, "Only admin can approve or reject a turf");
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
