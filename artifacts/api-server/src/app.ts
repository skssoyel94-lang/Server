import express, { type Express, type ErrorRequestHandler } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { ResolverError } from "./lib/extraction-pool";

const app: Express = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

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
app.use(cors({ origin: process.env["CORS_ORIGIN"] ?? false }));
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (error instanceof ResolverError) {
    if (error.statusCode >= 500) {
      req.log.error({ err: error, code: error.code }, "Resolver request failed");
    } else {
      req.log.warn({ code: error.code }, error.message);
    }
    res.status(error.statusCode).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }

  if (error?.name === "ZodError") {
    res.status(400).json({
      success: false,
      error: { code: "invalid_request", message: "Request validation failed", details: error.issues },
    });
    return;
  }

  req.log.error({ err: error }, "Unhandled API error");
  res.status(500).json({
    success: false,
    error: { code: "internal_error", message: "An unexpected server error occurred" },
  });
};

app.use(errorHandler);

export default app;
