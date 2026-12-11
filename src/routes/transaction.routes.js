import express from "express";
import {
  exportTransactionsCsv,
  getTransactions,
  getTransactionById,
} from "../controllers/transaction.controller.js";

import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";

const router = express.Router();

// Transaction records are a read-only master ledger log populated exclusively
// by domain workflows (deposits, withdrawals, transfers, loans, and term deposits).
router.use(protect);

// View transactions
router.get(
  "/",
  authorize("transactions.view"),
  getTransactions
);

// Export transactions CSV (branch-scoped)
router.get(
  "/export",
  authorize("transactions.view"),
  exportTransactionsCsv
);

// Get transaction details (with GL & Sub-ledger entries)
router.get(
  "/:id",
  authorize("transactions.view"),
  getTransactionById
);

export default router;
