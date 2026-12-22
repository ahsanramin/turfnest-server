import app from "./app";
import { config } from "./config";

// Local / long-running host: listen. On Vercel the exported app is the
// serverless handler (see vercel.json), so we must not bind a port there.
if (!process.env.VERCEL) {
  app.listen(config.port, () => {
    console.log(`TurfNest server listening on http://localhost:${config.port}`);
    console.log(`Client origins: ${config.clientUrls.join(", ")}`);
    if (!config.mongodbUri) {
      console.warn("MONGODB_URI is not set — /health will report degraded until it is.");
    }
  });
}

export default app;
