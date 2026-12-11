import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createFixedDeposit,
  getFixedDeposits,
  getFixedDepositById,
  closeFixedDeposit,
  renewFixedDeposit,
  createRecurringDeposit,
  getRecurringDeposits,
  getRecurringDepositById,
  payRDInstallment,
  markMissedRDInstallments,
  closeRecurringDeposit,
} from "../controllers/termDeposit.controller.js";
import {
  getTermDepositProducts,
  seedTermDepositProducts,
  createTermDepositProduct,
  updateTermDepositProduct,
  updateTermDepositProductStatus,
} from "../controllers/termDepositProduct.controller.js";

const router = express.Router();

router.use(protect);

// Term Deposit Schemes (FD / RD Slabs)
router.get("/products", authorize(PERMISSIONS.TERM_DEPOSIT_VIEW), getTermDepositProducts);
router.post("/products/seed", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), seedTermDepositProducts);
router.post("/products", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), createTermDepositProduct);
router.patch("/products/:productId", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), updateTermDepositProduct);
router.patch(
  "/products/:productId/status",
  authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE),
  updateTermDepositProductStatus
);

// Fixed Deposits
router.get("/fd", authorize(PERMISSIONS.TERM_DEPOSIT_VIEW), getFixedDeposits);
router.post("/fd", authorize(PERMISSIONS.TERM_DEPOSIT_CREATE), createFixedDeposit);
router.get("/fd/:id", authorize(PERMISSIONS.TERM_DEPOSIT_VIEW), getFixedDepositById);
router.post("/fd/:id/close", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), closeFixedDeposit);
router.post("/fd/:id/renew", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), renewFixedDeposit);

// Recurring Deposits
router.get("/rd", authorize(PERMISSIONS.TERM_DEPOSIT_VIEW), getRecurringDeposits);
router.post("/rd", authorize(PERMISSIONS.TERM_DEPOSIT_CREATE), createRecurringDeposit);
router.get("/rd/:id", authorize(PERMISSIONS.TERM_DEPOSIT_VIEW), getRecurringDepositById);
router.post(
  "/rd/:id/installments/:installmentNumber/pay",
  authorize(PERMISSIONS.TERM_DEPOSIT_CREATE),
  payRDInstallment
);
router.post(
  "/rd/:id/mark-missed",
  authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE),
  markMissedRDInstallments
);
router.post("/rd/:id/close", authorize(PERMISSIONS.TERM_DEPOSIT_MANAGE), closeRecurringDeposit);

export default router;
