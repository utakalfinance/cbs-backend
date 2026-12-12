
import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";

import connectDB from "./config/db.js";
import authRoutes from "./routes/auth.routes.js";
import customerRoutes from "./routes/customer.routes.js";
import accountRoutes from "./routes/account.routes.js";
import transactionRoutes from "./routes/transaction.routes.js";
import depositRoutes from "./routes/deposit.routes.js";
import withdrawalRoutes from "./routes/withdrawal.routes.js";
import transferRoutes from "./routes/transfer.routes.js";
import beneficiaryRoutes from "./routes/beneficiary.routes.js";
import glRoutes from "./routes/gl.routes.js";
import termDepositRoutes from "./routes/termDeposit.routes.js";
import loanRoutes from "./routes/loan.routes.js";
import employeeRoutes from "./routes/employee.routes.js";
import branchRoutes from "./routes/branch.routes.js";
import reportRoutes from "./routes/report.routes.js";
import auditRoutes from "./routes/audit.routes.js";
import settingsRoutes from "./routes/settings.routes.js";
import portalRoutes from "./routes/portal.routes.js";
import integrationRoutes from "./routes/integration.routes.js";
import memberRoutes from "./routes/member.routes.js";
import dailyCollectionRoutes from "./routes/dailyCollection.routes.js";
import { auditMiddleware } from "./middleware/audit.middleware.js";
import { startLoanEodScheduler } from "./services/loanEod.service.js";
import { startMemberSyncWorker } from "./services/memberSync.service.js";
import { ensureStorageDirectories } from "./utils/documentStorage.js";

dotenv.config();

const app = express();

app.set("trust proxy", 1);

const allowedOrigins = String(process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// Security and middleware
app.use(helmet());

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin.replace(/\/+$/, ""))) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);

app.use(
  "/api/integrations",
  express.json({
    limit: "4mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use("/api/customers", express.json({ limit: "4mb" }));
app.use("/api/loans", express.json({ limit: "15mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

app.use(morgan("dev"));

// Rate limiting (must be mounted before API routes)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
  },
});

const authLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please try again after 15 minutes.",
  },
});

const financialMutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) => req.method === "GET" || req.method === "HEAD",
  message: {
    success: false,
    message: "Too many financial transaction requests. Please wait and try again.",
  },
});

app.use("/api", apiLimiter);
app.use("/api/auth/login", authLoginLimiter);
app.use("/api/deposits", financialMutationLimiter);
app.use("/api/withdrawals", financialMutationLimiter);
app.use("/api/transfers", financialMutationLimiter);
app.use("/api/portal/transfers", financialMutationLimiter);
app.use("/api/daily-collections", financialMutationLimiter);
app.use(auditMiddleware);
app.use("/api/auth", authRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/accounts", accountRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/deposits", depositRoutes);
app.use("/api/withdrawals", withdrawalRoutes);
app.use("/api/transfers", transferRoutes);
app.use("/api/beneficiaries", beneficiaryRoutes);
app.use("/api/gl", glRoutes);
app.use("/api/term-deposits", termDepositRoutes);
app.use("/api/loans", loanRoutes);
app.use("/api/employees", employeeRoutes);
app.use("/api/branches", branchRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/audit", auditRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/portal", portalRoutes);
app.use("/api/integrations", integrationRoutes);
app.use("/api/members", memberRoutes);
app.use("/api/daily-collections", dailyCollectionRoutes);

// Health check
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Nidhi Bank API is running",
    environment: process.env.NODE_ENV,
  });
});

// Start server
const PORT = process.env.PORT || 5002;

const startServer = async () => {
  await ensureStorageDirectories();
  await connectDB();
  startLoanEodScheduler();
  startMemberSyncWorker();

  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
};

startServer();
