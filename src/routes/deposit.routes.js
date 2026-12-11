import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createDeposit,
  getDeposits,
  getDepositById,
  approveDeposit,
  rejectDeposit,
  reverseDeposit,
  approveDepositReversal,
  rejectDepositReversal,
  clearChequeDeposit,
  bounceChequeDeposit,
} from "../controllers/deposit.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/",
  authorize(PERMISSIONS.DEPOSIT_VIEW),
  getDeposits
);

router.post(
  "/",
  authorize(PERMISSIONS.DEPOSIT_CREATE),
  createDeposit
);

router.patch(
  "/:id/approve",
  authorize(PERMISSIONS.DEPOSIT_APPROVE),
  approveDeposit
);

router.patch(
  "/:id/reject",
  authorize(PERMISSIONS.DEPOSIT_REJECT),
  rejectDeposit
);

router.patch(
  "/:id/reverse",
  authorize(PERMISSIONS.DEPOSIT_REVERSE),
  reverseDeposit
);

router.patch(
  "/:id/reverse/approve",
  authorize(PERMISSIONS.DEPOSIT_REVERSE),
  approveDepositReversal
);

router.patch(
  "/:id/reverse/reject",
  authorize(PERMISSIONS.DEPOSIT_REVERSE),
  rejectDepositReversal
);

router.patch(
  "/:id/clear",
  authorize(PERMISSIONS.DEPOSIT_APPROVE),
  clearChequeDeposit
);

router.patch(
  "/:id/bounce",
  authorize(PERMISSIONS.DEPOSIT_APPROVE),
  bounceChequeDeposit
);

router.get(
  "/:id",
  authorize(PERMISSIONS.DEPOSIT_VIEW),
  getDepositById
);

export default router;
