import cors from "cors";
import express from "express";
import helmet from "helmet";
import { config } from "./config";
import { dbStatus } from "./db";
import { landingHtml } from "./landing";
import { APPLE_ICON_PNG_BASE64, FAVICON_ICO_BASE64, ICON_PNG_BASE64, LOGO_WEBP_BASE64, OG_JPG_BASE64 } from "./logo-assets";
import { errorHandler, notFound } from "./middleware/error";
import adminRoutes from "./routes/admin";
import authRoutes from "./routes/auth";
import bookingRoutes from "./routes/bookings";
import notificationRoutes from "./routes/notifications";
import paymentRoutes from "./routes/payments";
import reviewRoutes from "./routes/reviews";
import statsRoutes from "./routes/stats";
import turfRoutes from "./routes/turfs";
import uploadRoutes from "./routes/upload";

const app = express();

app.use(helmet({ contentSecurityPolicy: false })); // landing page uses inline styles
app.use(
  cors({
    // CLIENT_URL may hold a comma-separated allow-list (prod + localhost).
    origin(origin, callback) {
      if (!origin || config.clientUrls.includes(origin.replace(/\/$/, ""))) {
        callback(null, true);
      } else {
        callback(new Error(`CORS: origin ${origin} is not allowed`));
      }
    },
    credentials: true,
  }),
);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// Brand assets (logo, favicon, social preview) served from encoded text assets.
const brandAssets: Array<[string, string, string]> = [
  ["/turfnest-logo.webp", LOGO_WEBP_BASE64, "image/webp"],
  ["/turfnest-og.jpg", OG_JPG_BASE64, "image/jpeg"],
  ["/favicon.ico", FAVICON_ICO_BASE64, "image/x-icon"],
  ["/icon.png", ICON_PNG_BASE64, "image/png"],
  ["/apple-icon.png", APPLE_ICON_PNG_BASE64, "image/png"],
];
for (const [route, base64, type] of brandAssets) {
  app.get(route, (_req, res) => res.type(type).set("Cache-Control", "public, max-age=604800, immutable").send(Buffer.from(base64, "base64")));
}

// Premium landing / docs (same page at both paths).
app.get("/", (_req, res) => res.type("html").send(landingHtml()));
app.get("/docs", (_req, res) => res.type("html").send(landingHtml()));

// Health works even without a database (lazy connection, degraded report).
app.get("/health", async (_req, res) => {
  const database = await dbStatus();
  res.json({
    success: true,
    status: database === "connected" ? "ok" : "degraded",
    service: "turfnest-server",
    database,
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/turfs", turfRoutes);
// GET /api/turfs/:id/reviews reuses the reviews router (turfId from param).
app.use("/api/turfs/:id/reviews", reviewRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/upload", uploadRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;
