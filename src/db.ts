import { MongoClient, type Collection, type Db, type Document } from "mongodb";
import { config } from "./config";
import { seedIfEmpty } from "./seed";
import { HttpError } from "./utils";

/**
 * Lazy MongoDB connection.
 *
 * The server boots (and /health + the landing page respond) even when
 * MONGODB_URI is missing or unreachable — the connection is only opened on
 * the first request that actually needs data, and demo data is seeded on
 * that first successful use. This keeps serverless cold starts cheap and
 * makes a misconfigured deploy diagnosable instead of crash-looping.
 */
let client: MongoClient | null = null;
let dbPromise: Promise<Db> | null = null;

export class DbUnavailableError extends HttpError {
  constructor(message = "Database is not configured. Set MONGODB_URI.") {
    super(503, message);
  }
}

async function connect(): Promise<Db> {
  if (!config.mongodbUri) throw new DbUnavailableError();
  client = new MongoClient(config.mongodbUri, {
    serverSelectionTimeoutMS: 8000,
  });
  await client.connect();
  const db = client.db(); // database name comes from the URI path
  await ensureIndexes(db);
  await seedIfEmpty(db);
  return db;
}

async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    db.collection("turfs").createIndex({ status: 1, area: 1, sport: 1 }),
    db.collection("turfs").createIndex({ ownerId: 1 }),
    db.collection("bookings").createIndex({ turfId: 1, bookingDate: 1 }),
    db.collection("bookings").createIndex({ playerId: 1, createdAt: -1 }),
    db.collection("bookings").createIndex({ ownerId: 1, createdAt: -1 }),
    // Unique transactionId is the payment idempotency guarantee.
    db.collection("payments").createIndex({ transactionId: 1 }, { unique: true }),
    db.collection("reviews").createIndex({ turfId: 1, createdAt: -1 }),
    db.collection("reviews").createIndex({ bookingId: 1 }, { unique: true }),
    db.collection("notifications").createIndex({ userId: 1, createdAt: -1 }),
    // Dashboard list sorts/filters (admin pages were collection-scanning).
    db.collection("users").createIndex({ createdAt: -1 }),
    db.collection("users").createIndex({ role: 1, createdAt: -1 }),
    db.collection("turfs").createIndex({ status: 1, createdAt: -1 }),
    db.collection("turfs").createIndex({ ownerId: 1, createdAt: 1 }),
    db.collection("bookings").createIndex({ createdAt: -1 }),
    db.collection("bookings").createIndex({ status: 1, createdAt: -1 }),
    db.collection("payments").createIndex({ createdAt: -1 }),
    db.collection("payments").createIndex({ purpose: 1, status: 1, turfId: 1 }),
    db.collection("payments").createIndex({ playerId: 1, createdAt: -1 }),
    db.collection("payments").createIndex({ ownerId: 1, createdAt: -1 }),
    db.collection("notifications").createIndex({ userId: 1, dedupeKey: 1 }),
    db.collection("reviews").createIndex({ createdAt: -1 }),
  ]);
}

export function getDb(): Promise<Db> {
  if (!dbPromise) {
    dbPromise = connect().catch((err) => {
      dbPromise = null; // allow retry on the next request
      if (err instanceof DbUnavailableError) throw err;
      console.error("[db] connection failed:", (err as Error).message);
      throw new DbUnavailableError("Database connection failed. Check MONGODB_URI.");
    });
  }
  return dbPromise;
}

export async function col<T extends Document = Document>(
  name: "users" | "turfs" | "bookings" | "payments" | "reviews" | "notifications",
): Promise<Collection<T>> {
  const db = await getDb();
  return db.collection<T>(name);
}

/** Non-throwing probe for /health. */
export async function dbStatus(): Promise<"connected" | "not_configured" | "unreachable"> {
  if (!config.mongodbUri) return "not_configured";
  try {
    const db = await Promise.race([
      getDb(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 4000),
      ),
    ]);
    await db.command({ ping: 1 });
    return "connected";
  } catch {
    return "unreachable";
  }
}

/** Fire-and-forget in-app notification; never blocks the main flow. */
export async function notify(
  userId: string,
  title: string,
  message: string,
  type = "info",
  link?: string,
  dedupeKey?: string,
): Promise<void> {
  try {
    const notifications = await col("notifications");
    if (dedupeKey && await notifications.findOne({ userId, dedupeKey })) return;
    await notifications.insertOne({
      userId, title, message, type, link, dedupeKey, isRead: false, createdAt: new Date(),
    });
  } catch (err) {
    console.error("[notify] failed:", (err as Error).message);
  }
}

/** Notify every admin (booking/payment/turf/fee/review events). */
export async function notifyAdmins(
  title: string, message: string, type = "info", link?: string, dedupeKey?: string,
): Promise<void> {
  try {
    const users = await col("users");
    const admins = await users.find({ role: "admin" }).project({ _id: 1 }).toArray();
    for (const a of admins) {
      await notify(String(a._id), title, message, type, link,
        dedupeKey ? `${dedupeKey}` : undefined);
    }
  } catch (err) {
    console.error("[notifyAdmins] failed:", (err as Error).message);
  }
}
