import { Router } from "express";
import multer from "multer";
import { config } from "../config";
import { verifyOwnerOrAdmin, verifyToken } from "../middleware/auth";
import { asyncHandler, HttpError } from "../utils";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new HttpError(400, "Only image files are allowed"));
  },
});

/**
 * POST /api/upload — owner/admin, multipart field "image".
 * Proxies to ImgBB so the API key stays server-side. Without IMGBB_API_KEY
 * the endpoint returns a clear 503 and the client can fall back to pasting
 * an image URL instead.
 */
router.post(
  "/",
  verifyToken,
  verifyOwnerOrAdmin,
  upload.single("image"),
  asyncHandler(async (req, res) => {
    if (!config.imgbbApiKey) {
      throw new HttpError(503, "Image upload is not configured. Set IMGBB_API_KEY, or paste an image URL.");
    }
    if (!req.file) throw new HttpError(400, 'Attach an image as multipart field "image"');

    const form = new FormData();
    form.append("image", req.file.buffer.toString("base64"));
    form.append("name", req.file.originalname.replace(/\.[^.]+$/, ""));

    const imgbbRes = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(config.imgbbApiKey)}`,
      { method: "POST", body: form },
    );
    const payload = (await imgbbRes.json().catch(() => null)) as {
      success?: boolean;
      data?: { url?: string; display_url?: string; thumb?: { url?: string } };
    } | null;
    if (!imgbbRes.ok || !payload?.success || !payload.data?.url) {
      throw new HttpError(502, "Image upload failed at ImgBB");
    }
    res.status(201).json({
      success: true,
      url: payload.data.url,
      displayUrl: payload.data.display_url || payload.data.url,
      thumbUrl: payload.data.thumb?.url,
    });
  }),
);

export default router;
