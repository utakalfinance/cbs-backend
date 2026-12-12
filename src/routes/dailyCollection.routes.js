import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import {
  approveCollectionBatch,
  createCollectionBatch,
  getCollectionBatches,
  getCommissions,
  listAssociates,
  lookupCollectionTargets,
  payCommission,
  rejectCollectionBatch,
  toggleAssociateAccess,
} from "../controllers/dailyCollection.controller.js";

const router = express.Router();

const authorizeAssociateOr = (permission) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  const perms = ROLE_PERMISSIONS[req.user.role] || [];
  if (perms.includes(permission) || req.user.isAssociate) {
    return next();
  }
  return res.status(403).json({
    success: false,
    message: "Forbidden: insufficient permissions",
  });
};

router.use(protect);

router.get(
  "/associates",
  authorizeAssociateOr(PERMISSIONS.DAILY_COLLECTION_VIEW),
  listAssociates
);
router.post(
  "/associates/toggle",
  authorize(PERMISSIONS.DAILY_COLLECTION_APPROVE),
  toggleAssociateAccess
);
router.get(
  "/targets",
  authorizeAssociateOr(PERMISSIONS.DAILY_COLLECTION_SUBMIT),
  lookupCollectionTargets
);

router.get(
  "/commissions",
  authorizeAssociateOr(PERMISSIONS.COMMISSION_VIEW),
  getCommissions
);
router.post(
  "/commissions/:id/pay",
  authorize(PERMISSIONS.COMMISSION_PAY),
  payCommission
);

router.get(
  "/",
  authorizeAssociateOr(PERMISSIONS.DAILY_COLLECTION_VIEW),
  getCollectionBatches
);
router.post(
  "/",
  authorizeAssociateOr(PERMISSIONS.DAILY_COLLECTION_SUBMIT),
  createCollectionBatch
);
router.post(
  "/:id/approve",
  authorize(PERMISSIONS.DAILY_COLLECTION_APPROVE),
  approveCollectionBatch
);
router.post(
  "/:id/reject",
  authorize(PERMISSIONS.DAILY_COLLECTION_APPROVE),
  rejectCollectionBatch
);

export default router;
