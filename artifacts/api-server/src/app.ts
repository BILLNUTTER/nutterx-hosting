import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes/index.js";
import { logger } from "./lib/logger.js";
import { connectMongo as connectDb } from "@workspace/mongo";
import { startSubscriptionCron } from "./services/subscriptionCron.js";
import { recoverApps } from "./services/processManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app: Express = express();

// Production platforms such as Heroku terminate TLS at a trusted proxy.
if (process.env.NODE_ENV === "production") app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

// In production, serve the pre-built frontend and let React Router handle client-side routing.
// FRONTEND_DIST can be overridden via env var; the default resolves relative to this compiled file.
if (process.env.NODE_ENV === "production") {
  const frontendDist =
    process.env.FRONTEND_DIST ??
    path.join(__dirname, "../../nutterx-hosting/dist/public");
  app.use(express.static(frontendDist));
  app.get("/*path", (_req, res) => {
    res.sendFile(path.join(frontendDist, "index.html"));
  });
}

connectDb().then(() => {
  logger.info("Connected to PostgreSQL");
  startSubscriptionCron();
  recoverApps().catch((err) => logger.error({ err }, "App recovery failed"));
}).catch((err) => {
  logger.error({ err }, "Failed to connect to PostgreSQL");
});

export default app;
