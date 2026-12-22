import bcrypt from "bcryptjs";
import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { col } from "../db";
import { verifyToken } from "../middleware/auth";
import type { UserDoc } from "../types";
import { asyncHandler, HttpError, parseObjectId, publicUser, signToken } from "../utils";

const router = Router();

const registerSchema = z.object({
  name: z.string().trim().min(2, "Name is required"),
  email: z.string().trim().toLowerCase().email("Valid email required"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  // Self-registration can never create an admin.
  role: z.enum(["player", "owner"]).default("player"),
  phone: z.string().trim().optional(),
  image: z.string().trim().optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

function authResponse(user: UserDoc) {
  const pub = publicUser(user);
  return { token: signToken(pub), user: pub };
}

// POST /api/auth/register
router.post(
  "/register",
  asyncHandler(async (req, res) => {
    const body = registerSchema.parse(req.body);
    const users = await col<UserDoc>("users");
    if (await users.findOne({ email: body.email })) {
      throw new HttpError(409, "An account with this email already exists");
    }
    const now = new Date();
    const doc: UserDoc = {
      name: body.name,
      email: body.email,
      password: await bcrypt.hash(body.password, 10),
      role: body.role,
      phone: body.phone,
      image: body.image,
      provider: "credentials",
      isBlocked: false,
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await users.insertOne(doc);
    doc._id = insertedId;
    res.status(201).json({ success: true, ...authResponse(doc) });
  }),
);

// POST /api/auth/login
router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const users = await col<UserDoc>("users");
    const user = await users.findOne({ email: body.email });
    if (!user || !user.password || !(await bcrypt.compare(body.password, user.password))) {
      throw new HttpError(401, "Invalid email or password");
    }
    if (user.isBlocked) throw new HttpError(403, "Your account has been blocked. Contact support.");
    res.json({ success: true, ...authResponse(user) });
  }),
);

/**
 * POST /api/auth/google  { code }
 * Server-side OAuth authorization-code exchange: the client sends Google's
 * `code`, we swap it for tokens using the client secret (never exposed to
 * the browser), read the verified profile, then upsert + issue our JWT.
 * Redirect URI must match the one registered in Google Cloud Console:
 *   {CLIENT_URL}/auth/google/callback
 */
router.post(
  "/google",
  asyncHandler(async (req, res) => {
    const { code } = z.object({ code: z.string().min(1) }).parse(req.body);
    if (!config.googleClientId || !config.googleClientSecret) {
      throw new HttpError(503, "Google sign-in is not configured on the server");
    }
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: `${config.clientUrl}/auth/google/callback`,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) throw new HttpError(401, "Google code exchange failed");
    const tokens = (await tokenRes.json()) as { access_token?: string };
    if (!tokens.access_token) throw new HttpError(401, "Google code exchange failed");

    const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!profileRes.ok) throw new HttpError(401, "Could not read Google profile");
    const profile = (await profileRes.json()) as {
      sub: string; email: string; name?: string; picture?: string; email_verified?: boolean;
    };
    if (!profile.email || profile.email_verified === false) {
      throw new HttpError(401, "Google account email is not verified");
    }

    const users = await col<UserDoc>("users");
    const email = profile.email.toLowerCase();
    let user: UserDoc | null = await users.findOne({ email });
    const now = new Date();
    if (!user) {
      const doc: UserDoc = {
        name: profile.name || email.split("@")[0],
        email,
        role: "player", // Google sign-ups start as players; admin can promote
        image: profile.picture,
        provider: "google",
        googleId: profile.sub,
        isBlocked: false,
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await users.insertOne(doc);
      doc._id = insertedId;
      user = doc;
    } else {
      await users.updateOne(
        { _id: user._id },
        { $set: { googleId: profile.sub, image: user.image || profile.picture, updatedAt: now } },
      );
      user = { ...user, googleId: profile.sub, image: user.image || profile.picture };
    }
    if (user.isBlocked) throw new HttpError(403, "Your account has been blocked. Contact support.");
    res.json({ success: true, ...authResponse(user) });
  }),
);

// GET /api/auth/me
router.get(
  "/me",
  verifyToken,
  asyncHandler(async (req, res) => {
    res.json({ success: true, user: req.user });
  }),
);

// PATCH /api/auth/me — profile self-service (never role / blocked flag)
router.patch(
  "/me",
  verifyToken,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(2).optional(),
        phone: z.string().trim().optional(),
        image: z.string().trim().optional(),
      })
      .parse(req.body);
    const users = await col<UserDoc>("users");
    const updated = await users.findOneAndUpdate(
      { _id: parseObjectId(req.user!.id) },
      { $set: { ...body, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) throw new HttpError(404, "User not found");
    res.json({ success: true, user: publicUser(updated) });
  }),
);

export default router;
