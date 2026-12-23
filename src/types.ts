import type { ObjectId } from "mongodb";

export type Role = "player" | "owner" | "admin";
export type TurfStatus = "pending" | "approved" | "rejected" | "unpublished";
export type BookingStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "completed"
  | "cancelled";
export type PaymentStatus = "unpaid" | "paid";

export interface UserDoc {
  _id?: ObjectId;
  name: string;
  email: string;
  password?: string; // bcrypt hash; absent for Google-only accounts
  role: Role;
  phone?: string;
  image?: string;
  provider: "credentials" | "google";
  googleId?: string;
  isBlocked: boolean;
  platformFeePaidAt?: Date; // set only after server-verified owner_fee payment
  platformFeeTransactionId?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface TurfDoc {
  _id?: ObjectId;
  name: string;
  description: string;
  sport: string;
  area: string;
  address: string;
  city: string;
  pricePerHour: number; // BDT
  indoorOutdoor: "indoor" | "outdoor";
  surface: string;
  size?: string;
  capacity?: number;
  amenities: string[];
  images: string[];
  openingTime: string; // "06:00"
  closingTime: string; // "23:00"
  status: TurfStatus;
  ownerId: string;
  ownerName?: string;
  ownerEmail?: string;
  rating: number;
  reviewCount: number;
  isFeatured: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface BookingDoc {
  _id?: ObjectId;
  turfId: string;
  playerId: string;
  ownerId: string;
  bookingDate: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  durationHours: number;
  amount: number; // BDT, computed server-side
  phone: string;
  teamName?: string;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  reference?: string; // TRF-XXXXXX, issued when paid or approved
  holdExpiresAt: Date; // unpaid pending bookings hold the slot for 15 minutes
  createdAt: Date;
  updatedAt: Date;
}

export interface PaymentDoc {
  _id?: ObjectId;
  purpose?: "booking" | "owner_fee" | "turf_fee"; // owner_fee = legacy per-owner fee, credited to one turf
  bookingId: string; // "" for turf publish-fee payments
  playerId: string;
  ownerId: string;
  turfId: string;
  amount: number; // BDT (booking amount)
  currency: string; // "BDT"
  stripeAmount: number; // cents actually charged in Stripe sandbox (USD)
  stripeCurrency: string; // "usd"
  transactionId: string; // Stripe Checkout Session id — unique, idempotency key
  method: "stripe";
  status: "paid";
  createdAt: Date;
}

export interface ReviewDoc {
  _id?: ObjectId;
  turfId: string;
  bookingId: string;
  playerId: string;
  playerName: string;
  playerImage?: string;
  rating: number; // 1-5
  comment: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface NotificationDoc {
  _id?: ObjectId;
  userId: string;
  title: string;
  message: string;
  type: string;
  link?: string;
  dedupeKey?: string; // admin event backfill/live de-duplication
  isRead: boolean;
  createdAt: Date;
}

/** Shape attached to req.user by verifyToken (always re-read from DB). */
export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  phone?: string;
  image?: string;
  isBlocked: boolean;
  platformFeePaidAt?: Date;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}
