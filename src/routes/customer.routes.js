import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  activateCustomerMembership,
  approveCustomerOnboarding,
  checkDuplicateCustomer,
  createCustomer,
  deactivateCustomer,
  deleteCustomerKycDocument,
  getCustomer360Summary,
  getCustomerById,
  getCustomerKycDocument,
  getCustomers,
  provisionCustomerPortalAccess,
  rejectCustomerOnboarding,
  reviewCustomerKycDocument,
  toggleCustomerPortalStatus,
  transferCustomerBranch,
  unmaskCustomerPii,
  updateCustomer,
  updateCustomerKycStatus,
  updateCustomerStatus,
  uploadCustomerKycDocument,
} from "../controllers/customer.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/",
  authorize(PERMISSIONS.CUSTOMER_VIEW),
  getCustomers
);

router.post(
  "/check-duplicate",
  authorize(PERMISSIONS.CUSTOMER_CREATE),
  checkDuplicateCustomer
);

router.post(
  "/",
  authorize(PERMISSIONS.CUSTOMER_CREATE),
  createCustomer
);

router.get(
  "/:id",
  authorize(PERMISSIONS.CUSTOMER_VIEW),
  getCustomerById
);

router.get(
  "/:id/summary-360",
  authorize(PERMISSIONS.CUSTOMER_VIEW),
  getCustomer360Summary
);

router.post(
  "/:id/unmask-pii",
  authorize(PERMISSIONS.CUSTOMER_UNMASK_PII),
  unmaskCustomerPii
);

router.post(
  "/:id/approve",
  authorize(PERMISSIONS.CUSTOMER_APPROVE),
  approveCustomerOnboarding
);

router.post(
  "/:id/reject",
  authorize(PERMISSIONS.CUSTOMER_APPROVE),
  rejectCustomerOnboarding
);

router.put(
  "/:id",
  authorize(PERMISSIONS.CUSTOMER_UPDATE),
  updateCustomer
);

router.post(
  "/:id/kyc-documents",
  authorize(PERMISSIONS.CUSTOMER_UPDATE),
  uploadCustomerKycDocument
);

router.get(
  "/:id/kyc-documents/:docId",
  authorize(PERMISSIONS.CUSTOMER_VIEW),
  getCustomerKycDocument
);

router.patch(
  "/:id/kyc-documents/:docId/review",
  authorize(PERMISSIONS.CUSTOMER_KYC_VERIFY),
  reviewCustomerKycDocument
);

router.delete(
  "/:id/kyc-documents/:docId",
  authorize(PERMISSIONS.CUSTOMER_UPDATE),
  deleteCustomerKycDocument
);

router.post(
  "/:id/portal-access",
  authorize(PERMISSIONS.CUSTOMER_PORTAL_MANAGE),
  provisionCustomerPortalAccess
);

router.patch(
  "/:id/portal-status",
  authorize(PERMISSIONS.CUSTOMER_PORTAL_MANAGE),
  toggleCustomerPortalStatus
);

router.patch(
  "/:id/kyc",
  authorize(PERMISSIONS.CUSTOMER_KYC_VERIFY),
  updateCustomerKycStatus
);

router.patch(
  "/:id/status",
  authorize(PERMISSIONS.CUSTOMER_LIFECYCLE_MANAGE),
  updateCustomerStatus
);

router.post(
  "/:id/membership",
  authorize(PERMISSIONS.CUSTOMER_APPROVE),
  activateCustomerMembership
);

router.post(
  "/:id/transfer-branch",
  authorize(PERMISSIONS.CUSTOMER_APPROVE),
  transferCustomerBranch
);

router.patch(
  "/:id/deactivate",
  authorize(PERMISSIONS.CUSTOMER_DELETE),
  deactivateCustomer
);

export default router;
