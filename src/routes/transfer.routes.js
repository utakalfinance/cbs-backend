import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createTransfer,
  getTransfers,
  getTransferById,
  approveTransfer,
  rejectTransfer,
  cancelTransfer,
  reverseTransfer,
  approveTransferReversal,
  rejectTransferReversal,
  settleExternalTransfer,
  returnExternalTransfer,
} from "../controllers/transfer.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/",
  authorize(PERMISSIONS.TRANSFER_VIEW),
  getTransfers
);

router.post(
  "/",
  authorize(PERMISSIONS.TRANSFER_CREATE),
  createTransfer
);

router.patch(
  "/:id/approve",
  authorize(PERMISSIONS.TRANSFER_APPROVE),
  approveTransfer
);

router.patch(
  "/:id/reject",
  authorize(PERMISSIONS.TRANSFER_REJECT),
  rejectTransfer
);

router.patch(
  "/:id/cancel",
  authorize(PERMISSIONS.TRANSFER_CREATE),
  cancelTransfer
);

router.patch(
  "/:id/reverse",
  authorize(PERMISSIONS.TRANSFER_REVERSE),
  reverseTransfer
);

router.patch(
  "/:id/reverse/approve",
  authorize(PERMISSIONS.TRANSFER_REVERSE),
  approveTransferReversal
);

router.patch(
  "/:id/reverse/reject",
  authorize(PERMISSIONS.TRANSFER_REVERSE),
  rejectTransferReversal
);

router.patch(
  "/:id/settle",
  authorize(PERMISSIONS.TRANSFER_APPROVE),
  settleExternalTransfer
);

router.patch(
  "/:id/return",
  authorize(PERMISSIONS.TRANSFER_APPROVE),
  returnExternalTransfer
);

router.get(
  "/:id",
  authorize(PERMISSIONS.TRANSFER_VIEW),
  getTransferById
);

export default router;
