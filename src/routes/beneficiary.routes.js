import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createBeneficiary,
  getBeneficiaries,
  updateBeneficiaryStatus,
} from "../controllers/beneficiary.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/",
  authorize(PERMISSIONS.BENEFICIARY_VIEW),
  getBeneficiaries
);

router.post(
  "/",
  authorize(PERMISSIONS.BENEFICIARY_MANAGE),
  createBeneficiary
);

router.patch(
  "/:id/status",
  authorize(PERMISSIONS.BENEFICIARY_MANAGE),
  updateBeneficiaryStatus
);

export default router;
