import bcrypt from "bcryptjs";
import type { Db } from "mongodb";
import { config } from "./config";
import type { TurfDoc, UserDoc } from "./types";

/**
 * Demo accounts seeded on first DB use (only when the users collection is
 * empty). Documented in the README so reviewers can log in per role.
 */
export const DEMO_USERS = [
  { name: "Demo Player", email: "player@turfnest.demo", password: "Player@123", role: "player" as const, phone: "01700000001" },
  { name: "Demo Owner", email: "owner@turfnest.demo", password: "Owner@123", role: "owner" as const, phone: "01700000002" },
  { name: "Demo Admin", email: "admin@turfnest.demo", password: "Admin@123", role: "admin" as const, phone: "01700000003" },
];

const img = (id: string) =>
  `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1200&q=80`;

// 12 approved turfs across Dhaka areas + 1 pending example (admin approval demo).
const TURF_SEED: Array<Omit<TurfDoc, "_id" | "ownerId" | "createdAt" | "updatedAt">> = [
  { name: "GreenArena Uttara", description: "Premium rooftop football turf with FIFA-grade artificial grass, floodlights and a viewing deck.", sport: "Football", area: "Uttara", address: "Sector 11, Uttara", city: "Dhaka", pricePerHour: 1500, indoorOutdoor: "outdoor", surface: "Artificial Grass", size: "40m x 20m", capacity: 14, amenities: ["Floodlights", "Changing Room", "Parking", "Drinking Water", "Bib & Ball"], images: [img("photo-1529900748604-07564a03e7a6"), img("photo-1574629810360-7efbbe195018")], openingTime: "06:00", closingTime: "23:00", status: "approved", ownerName: "Demo Owner", rating: 4.8, reviewCount: 42, isFeatured: true },
  { name: "Mirpur Futsal Hub", description: "Indoor futsal court with shock-absorbent flooring, air conditioning and digital scoreboard.", sport: "Futsal", area: "Mirpur", address: "Mirpur 10, Dhaka", city: "Dhaka", pricePerHour: 1200, indoorOutdoor: "indoor", surface: "Wooden Court", size: "30m x 15m", capacity: 10, amenities: ["Air Conditioning", "Scoreboard", "Changing Room", "Locker"], images: [img("photo-1517466787929-bc90951d0974"), img("photo-1553778263-73a83bab9b0c")], openingTime: "07:00", closingTime: "22:00", status: "approved", ownerName: "Demo Owner", rating: 4.6, reviewCount: 31, isFeatured: true },
  { name: "Dhanmondi Cricket Cage", description: "Net practice cage with bowling machine, turf wicket and video analysis corner.", sport: "Cricket", area: "Dhanmondi", address: "Road 27, Dhanmondi", city: "Dhaka", pricePerHour: 1000, indoorOutdoor: "outdoor", surface: "Turf Wicket", size: "25m x 8m", capacity: 8, amenities: ["Bowling Machine", "Floodlights", "Kit Rental"], images: [img("photo-1531415074968-036ba1b575da"), img("photo-1624526267942-ab0ff8a3e972")], openingTime: "06:00", closingTime: "21:00", status: "approved", ownerName: "Demo Owner", rating: 4.7, reviewCount: 28, isFeatured: false },
  { name: "Banani Sky Turf", description: "Rooftop 7-a-side football under the skyline with premium turf and cafe lounge.", sport: "Football", area: "Banani", address: "Road 11, Banani", city: "Dhaka", pricePerHour: 2000, indoorOutdoor: "outdoor", surface: "Artificial Grass", size: "45m x 25m", capacity: 14, amenities: ["Floodlights", "Cafe", "Parking", "Changing Room", "Shower"], images: [img("photo-1459865264687-595d652de67e"), img("photo-1489944440615-453fc2b6a9a9")], openingTime: "06:00", closingTime: "23:00", status: "approved", ownerName: "Demo Owner", rating: 4.9, reviewCount: 57, isFeatured: true },
  { name: "Mohammadpur Sports Yard", description: "Budget-friendly multi-sport ground for football and cricket with natural grass.", sport: "Football", area: "Mohammadpur", address: "Ring Road, Mohammadpur", city: "Dhaka", pricePerHour: 800, indoorOutdoor: "outdoor", surface: "Natural Grass", size: "50m x 30m", capacity: 22, amenities: ["Parking", "Drinking Water", "Bib & Ball"], images: [img("photo-1508098682722-e99c43a406b2"), img("photo-1431324155629-1a6deb1dec8d")], openingTime: "06:00", closingTime: "20:00", status: "approved", ownerName: "Demo Owner", rating: 4.3, reviewCount: 19, isFeatured: false },
  { name: "Bashundhara Indoor Arena", description: "Climate-controlled indoor arena for futsal and badminton with pro lighting.", sport: "Futsal", area: "Bashundhara", address: "Block C, Bashundhara R/A", city: "Dhaka", pricePerHour: 1800, indoorOutdoor: "indoor", surface: "Synthetic Court", size: "35m x 18m", capacity: 12, amenities: ["Air Conditioning", "Changing Room", "Locker", "Parking", "Cafe"], images: [img("photo-1579952363873-27f3bade9f55"), img("photo-1517927033932-b3d18e61fb3a")], openingTime: "07:00", closingTime: "23:00", status: "approved", ownerName: "Demo Owner", rating: 4.7, reviewCount: 36, isFeatured: true },
  { name: "Gulshan Tennis Club Court", description: "Hard tennis court with coaching on request and evening floodlights.", sport: "Tennis", area: "Gulshan", address: "Gulshan Avenue", city: "Dhaka", pricePerHour: 1600, indoorOutdoor: "outdoor", surface: "Hard Court", size: "23m x 11m", capacity: 4, amenities: ["Floodlights", "Racket Rental", "Changing Room"], images: [img("photo-1554068865-24cecd4e34b8"), img("photo-1595435934249-5df7ed86e1c0")], openingTime: "06:00", closingTime: "21:00", status: "approved", ownerName: "Demo Owner", rating: 4.5, reviewCount: 14, isFeatured: false },
  { name: "Khilgaon Badminton Hall", description: "Four wooden badminton courts with tournament lighting and shuttle rental.", sport: "Badminton", area: "Khilgaon", address: "Khilgaon Chowdhurypara", city: "Dhaka", pricePerHour: 600, indoorOutdoor: "indoor", surface: "Wooden Court", size: "13m x 6m", capacity: 4, amenities: ["Air Conditioning", "Shuttle Rental", "Locker"], images: [img("photo-1626224583764-f87db24ac4ea"), img("photo-1613918431703-aa50889e3be9")], openingTime: "07:00", closingTime: "22:00", status: "approved", ownerName: "Demo Owner", rating: 4.4, reviewCount: 22, isFeatured: false },
  { name: "Uttara Cricket Academy Ground", description: "Full-size cricket ground with sight screens, pavilion and match officials on request.", sport: "Cricket", area: "Uttara", address: "Sector 14, Uttara", city: "Dhaka", pricePerHour: 2500, indoorOutdoor: "outdoor", surface: "Natural Grass", size: "120m oval", capacity: 30, amenities: ["Pavilion", "Parking", "Scoreboard", "Drinking Water"], images: [img("photo-1589801258579-18e091f4ca26"), img("photo-1593341646782-e0b495cff86d")], openingTime: "06:00", closingTime: "18:00", status: "approved", ownerName: "Demo Owner", rating: 4.8, reviewCount: 25, isFeatured: true },
  { name: "Jatrabari Football Turf", description: "New-generation artificial turf, 6-a-side, ideal for evening leagues.", sport: "Football", area: "Jatrabari", address: "Jatrabari Mor", city: "Dhaka", pricePerHour: 900, indoorOutdoor: "outdoor", surface: "Artificial Grass", size: "35m x 18m", capacity: 12, amenities: ["Floodlights", "Bib & Ball", "Drinking Water"], images: [img("photo-1560272564-c83b66b1ad12"), img("photo-1526232761682-d26e03ac148e")], openingTime: "06:00", closingTime: "23:00", status: "approved", ownerName: "Demo Owner", rating: 4.2, reviewCount: 11, isFeatured: false },
  { name: "Wari Basketball Court", description: "Outdoor basketball court with acrylic surface and adjustable hoops.", sport: "Basketball", area: "Wari", address: "Rankin Street, Wari", city: "Dhaka", pricePerHour: 700, indoorOutdoor: "outdoor", surface: "Acrylic Court", size: "28m x 15m", capacity: 10, amenities: ["Floodlights", "Ball Rental", "Drinking Water"], images: [img("photo-1546519638-68e109498ffc"), img("photo-1504450758481-7338eba7524a")], openingTime: "06:00", closingTime: "21:00", status: "approved", ownerName: "Demo Owner", rating: 4.4, reviewCount: 9, isFeatured: false },
  { name: "Aftabnagar Futsal Point", description: "Compact futsal turf with cage netting, great for 5-a-side quick games.", sport: "Futsal", area: "Aftabnagar", address: "Block D, Aftabnagar", city: "Dhaka", pricePerHour: 1100, indoorOutdoor: "outdoor", surface: "Artificial Grass", size: "30m x 15m", capacity: 10, amenities: ["Floodlights", "Changing Room", "Parking"], images: [img("photo-1518604666860-9ed391f76460"), img("photo-1552318965-6e6be7484ada")], openingTime: "06:00", closingTime: "23:00", status: "approved", ownerName: "Demo Owner", rating: 4.5, reviewCount: 17, isFeatured: false },
  // Pending example so the admin approval queue is demonstrable out of the box.
  { name: "Purbachal Future Turf", description: "Upcoming premium turf in Purbachal — awaiting admin approval.", sport: "Football", area: "Purbachal", address: "Sector 5, Purbachal", city: "Dhaka", pricePerHour: 1300, indoorOutdoor: "outdoor", surface: "Artificial Grass", size: "40m x 20m", capacity: 14, amenities: ["Floodlights", "Parking"], images: [img("photo-1529900748604-07564a03e7a6")], openingTime: "06:00", closingTime: "22:00", status: "pending", ownerName: "Demo Owner", rating: 0, reviewCount: 0, isFeatured: false },
];

export async function seedIfEmpty(db: Db): Promise<void> {
  const users = db.collection<UserDoc>("users");
  const turfs = db.collection<TurfDoc>("turfs");
  const now = new Date();

  let ownerId = "";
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
    const res = await users.insertMany(docs);
    ownerId = String(res.insertedIds[1]); // demo owner
    console.log("[seed] demo users created");
  }

  if ((await turfs.countDocuments()) === 0) {
    if (!ownerId) {
      const owner = await users.findOne({ email: "owner@turfnest.demo" });
      ownerId = owner ? String(owner._id) : "seed-owner";
    }
    await turfs.insertMany(
      TURF_SEED.map((t) => ({
        ...t,
        ownerId,
        ownerEmail: "owner@turfnest.demo",
        createdAt: now,
        updatedAt: now,
      })),
    );
    console.log("[seed] 12 approved turfs + 1 pending turf created");
  }
}
