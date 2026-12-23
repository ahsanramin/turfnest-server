import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { ObjectId, type Document } from "mongodb";
import { config } from "./config";
import type { AuthUser, TurfDoc, UserDoc } from "./types";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type AsyncHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<unknown>;

/** Wrap async route handlers so rejections reach the error handler. */
export const asyncHandler =
  (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(fn(req, res, next)).catch(next);

export function signToken(user: { id: string; email: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn } as jwt.SignOptions,
  );
}

export function publicUser(u: UserDoc): AuthUser & { createdAt?: Date } {
  return {
    id: String(u._id),
    name: u.name,
    email: u.email,
    role: u.role,
    phone: u.phone,
    image: u.image,
    isBlocked: !!u.isBlocked,
    platformFeePaidAt: u.platformFeePaidAt,
    createdAt: u.createdAt,
  };
}

/** Turf serialization adds client-friendly aliases (title, price, image). */
export const slugify = (name: string) =>
  name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

export function publicTurf(t: TurfDoc & Document) {
  return {
    ...t,
    slug: slugify(t.name),
    id: String(t._id),
    title: t.name,
    price: t.pricePerHour,
    image: t.images?.[0] || "",
  };
}

export function withId<T extends Document>(doc: T) {
  return { ...doc, id: String(doc._id) };
}

export function parseObjectId(id: string): ObjectId {
  if (!ObjectId.isValid(id)) throw new HttpError(400, "Invalid id");
  return new ObjectId(id);
}

export function pagination(req: Request) {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 12));
  return { page, limit, skip: (page - 1) * limit };
}

/** "HH:mm" -> minutes since midnight. Throws on malformed input. */
export function timeToMinutes(t: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t);
  if (!m) throw new HttpError(400, `Invalid time "${t}", expected HH:mm`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function minutesToTime(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Last N day labels (YYYY-MM-DD) ending today, oldest first. */
export function lastDays(n: number): string[] {
  const out: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
