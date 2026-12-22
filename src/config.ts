import dotenv from "dotenv";

dotenv.config();

const clientUrls = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((u) => u.trim().replace(/\/$/, ""))
  .filter(Boolean);

export const config = {
  port: Number(process.env.PORT || 5000),
  nodeEnv: process.env.NODE_ENV || "development",
  clientUrls,
  /** First client origin — used for OAuth redirect + Stripe return URLs. */
  clientUrl: clientUrls[0] || "http://localhost:3000",
  jwtSecret: process.env.JWT_SECRET || "turfnest-dev-secret-change-me",
  jwtExpiresIn: "7d",
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  mongodbUri: process.env.MONGODB_URI || "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
  adminName: process.env.ADMIN_NAME || "TurfNest Admin",
  adminEmail: (process.env.ADMIN_EMAIL || "").toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || "",
  smtp: {
    host: process.env.SMTP_HOST || "",
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    from: process.env.SMTP_FROM || "",
  },
};
