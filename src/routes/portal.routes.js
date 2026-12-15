import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  createPortalBeneficiary,
  createPortalTransfer,
  getPortalAccountStatement,
  getPortalAccountStatementPdf,
  getPortalBeneficiaries,
  getPortalLoans,
  getPortalOverview,
  getPortalTermDeposits,
  getPortalTransfers,
  togglePortalBeneficiaryStatus,
} from "../controllers/portal.controller.js";

const router = express.Router();

const requireCustomerPortal = (req, res, next) => {
  if (!["customer", "associate"].includes(req.user?.role) || !req.user?.customer) {
    return res.status(403).json({
      success: false,
      message: "Customer portal access is restricted to customer accounts",
    });
  }
  return next();
};

router.use(protect, requireCustomerPortal);

router.get("/overview", authorize(PERMISSIONS.PORTAL_VIEW), getPortalOverview);
router.get(
  "/accounts/:accountId/statement",
  authorize(PERMISSIONS.PORTAL_VIEW),
  getPortalAccountStatement
);
router.get(
  "/accounts/:accountId/statement/pdf",
  authorize(PERMISSIONS.PORTAL_VIEW),
  getPortalAccountStatementPdf
);
router.get(
  "/term-deposits",
  authorize(PERMISSIONS.PORTAL_VIEW),
  getPortalTermDeposits
);
router.get("/loans", authorize(PERMISSIONS.PORTAL_VIEW), getPortalLoans);

router.get(
  "/beneficiaries",
  authorize(PERMISSIONS.PORTAL_BENEFICIARIES),
  getPortalBeneficiaries
);
router.post(
  "/beneficiaries",
  authorize(PERMISSIONS.PORTAL_BENEFICIARIES),
  createPortalBeneficiary
);
router.patch(
  "/beneficiaries/:id/status",
  authorize(PERMISSIONS.PORTAL_BENEFICIARIES),
  togglePortalBeneficiaryStatus
);

router.get(
  "/transfers",
  authorize(PERMISSIONS.PORTAL_TRANSFER),
  getPortalTransfers
);
router.post(
  "/transfers",
  authorize(PERMISSIONS.PORTAL_TRANSFER),
  createPortalTransfer
);

export default router;
