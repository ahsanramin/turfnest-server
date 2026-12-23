import bcrypt from "bcryptjs";
import type { Db } from "mongodb";
import { config } from "./config";
import type { UserDoc } from "./types";

/**
 * Demo accounts seeded on first DB use (only when the users collection is
 * empty). Documented in the README so reviewers can log in per role.
 */
export const DEMO_USERS = [
  { name: "Demo Player", email: "player@turfnest.demo", password: "Player@123", role: "player" as const, phone: "01700000001" },
  { name: "Demo Owner", email: "owner@turfnest.demo", password: "Owner@123", role: "owner" as const, phone: "01700000002" },
  { name: "Demo Admin", email: "admin@turfnest.demo", password: "Admin@123", role: "admin" as const, phone: "01700000003" },
];

export async function seedIfEmpty(db: Db): Promise<void> {
  const users = db.collection<UserDoc>("users");
  const turfs = db.collection("turfs");
  const now = new Date();

  if ((await users.countDocuments()) === 0) {
    const docs: UserDoc[] = [];
    for (const u of DEMO_USERS) {
      docs.push({
        name: u.name,
        email: u.email,
        password: await bcrypt.hash(u.password, 10),
        role: u.role,
        phone: u.phone,
        provider: "credentials",
        isBlocked: false,
        createdAt: now,
        updatedAt: now,
      });
    }
    // Optional real admin from env, in addition to the demo admin.
    if (config.adminEmail && config.adminPassword &&
        !DEMO_USERS.some((u) => u.email === config.adminEmail)) {
      docs.push({
        name: config.adminName,
        email: config.adminEmail,
        password: await bcrypt.hash(config.adminPassword, 10),
        role: "admin",
        provider: "credentials",
        isBlocked: false,
        createdAt: now,
        updatedAt: now,
      });
    }
    await users.insertMany(docs);
    console.log("[seed] demo users created");
  }

  // Ensure the demo admin exists even on an existing database (it was
  // removed once, then requested back for dashboard checking).
  const demoAdmin = DEMO_USERS.find((u) => u.role === "admin")!;
  const existingDemoAdmin = await users.findOne({ email: demoAdmin.email });
  if (!existingDemoAdmin) {
    await users.insertOne({
      name: demoAdmin.name,
      email: demoAdmin.email,
      password: await bcrypt.hash(demoAdmin.password, 10),
      role: "admin",
      phone: demoAdmin.phone,
      provider: "credentials",
      isBlocked: false,
      createdAt: now,
      updatedAt: now,
    });
    console.log("[seed] demo admin created");
  } else if (existingDemoAdmin.role !== "admin" || existingDemoAdmin.isBlocked) {
    await users.updateOne(
      { _id: existingDemoAdmin._id },
      { $set: { role: "admin", isBlocked: false, updatedAt: now } },
    );
  }

  // Remove previously seeded fake turfs and records created only for them.
  const fakeTurfs = await turfs.find({ ownerEmail: "owner@turfnest.demo" }).project({ _id: 1 }).toArray();
  if (fakeTurfs.length) {
    const ids = fakeTurfs.map((x) => String(x._id));
    const bookings = await db.collection("bookings").find({ turfId: { $in: ids } }).project({ _id: 1 }).toArray();
    const bookingIds = bookings.map((x) => String(x._id));
    await db.collection("payments").deleteMany({ bookingId: { $in: bookingIds } });
    await db.collection("bookings").deleteMany({ turfId: { $in: ids } });
    await db.collection("reviews").deleteMany({ turfId: { $in: ids } });
    await turfs.deleteMany({ _id: { $in: fakeTurfs.map((x) => x._id) } });
    console.log("[seed] removed fake seed turfs");
  }
}
