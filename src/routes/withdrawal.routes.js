import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createWithdrawal,
  getWithdrawals,
  getWithdrawalById,
  approveWithdrawal,
  rejectWithdrawal,
  cancelWithdrawal,
  reverseWithdrawal,
  approveWithdrawalReversal,
  rejectWithdrawalReversal,
} from "../controllers/withdrawal.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/",
  authorize(PERMISSIONS.WITHDRAWAL_VIEW),
  getWithdrawals
);

router.post(
  "/",
  authorize(PERMISSIONS.WITHDRAWAL_CREATE),
  createWithdrawal
);

router.patch(
  "/:id/approve",
  authorize(PERMISSIONS.WITHDRAWAL_APPROVE),
  approveWithdrawal
);

router.patch(
  "/:id/reject",
  authorize(PERMISSIONS.WITHDRAWAL_REJECT),
  rejectWithdrawal
);

router.patch(
  "/:id/cancel",
  authorize(PERMISSIONS.WITHDRAWAL_CREATE),
  cancelWithdrawal
);

router.patch(
  "/:id/reverse",
  authorize(PERMISSIONS.WITHDRAWAL_REVERSE),
  reverseWithdrawal
);

router.patch(
  "/:id/reverse/approve",
  authorize(PERMISSIONS.WITHDRAWAL_REVERSE),
  approveWithdrawalReversal
);

router.patch(
  "/:id/reverse/reject",
  authorize(PERMISSIONS.WITHDRAWAL_REVERSE),
  rejectWithdrawalReversal
);

router.get(
  "/:id",
  authorize(PERMISSIONS.WITHDRAWAL_VIEW),
  getWithdrawalById
);

export default router;
