import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config";
import { col } from "../db";
import type { Role, UserDoc } from "../types";
import { asyncHandler, HttpError, parseObjectId, publicUser } from "../utils";

/**
 * verifyToken — JWT auth with a fresh DB read on every request.
 *
 * The token only carries identity (sub/email/role at issue time); the
 * authoritative role and blocked flag are re-read from MongoDB here, so an
 * admin blocking a user or changing their role takes effect immediately,
 * without waiting for the token to expire.
 */
export const verifyToken = asyncHandler(
  async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) throw new HttpError(401, "Authentication required");

    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    } catch {
      throw new HttpError(401, "Invalid or expired token");
    }
    if (!payload.sub) throw new HttpError(401, "Invalid token");

    const users = await col<UserDoc>("users");
    const user = await users.findOne({ _id: parseObjectId(String(payload.sub)) });
    if (!user) throw new HttpError(401, "Account no longer exists");
    if (user.isBlocked) {
      throw new HttpError(403, "Your account has been blocked. Contact support.");
    }
    req.user = publicUser(user);
    next();
  },
);

const requireRole =
  (...roles: Role[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) {
      return next(
        new HttpError(403, `Forbidden: requires role ${roles.join(" or ")}`),
      );
    }
    next();
  };

export const verifyPlayer = requireRole("player");
export const verifyOwner = requireRole("owner");
export const verifyAdmin = requireRole("admin");
export const verifyOwnerOrAdmin = requireRole("owner", "admin");
