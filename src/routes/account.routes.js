import express from "express";

import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  approveAccount,
  closeAndSettleAccount,
  createAccount,
  getAccounts,
  getAccountById,
  getAccountBalance,
  getAccountStatement,
  reactivateAccount,
  rejectAccount,
  runDormancyScan,
  updateAccountLien,
  updateAccountNominee,
  updateAccountStatus,
} from "../controllers/account.controller.js";
import {
  createSavingsProduct,
  getSavingsProducts,
  seedSavingsProducts,
  updateSavingsProduct,
  updateSavingsProductStatus,
} from "../controllers/savingsProduct.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/products",
  authorize(PERMISSIONS.ACCOUNT_VIEW),
  getSavingsProducts
);

router.post(
  "/products/seed",
  authorize(PERMISSIONS.ACCOUNT_PRODUCT_MANAGE),
  seedSavingsProducts
);

router.post(
  "/products",
  authorize(PERMISSIONS.ACCOUNT_PRODUCT_MANAGE),
  createSavingsProduct
);

router.patch(
  "/products/:productId",
  authorize(PERMISSIONS.ACCOUNT_PRODUCT_MANAGE),
  updateSavingsProduct
);

router.patch(
  "/products/:productId/status",
  authorize(PERMISSIONS.ACCOUNT_PRODUCT_MANAGE),
  updateSavingsProductStatus
);

router.get(
  "/",
  authorize(PERMISSIONS.ACCOUNT_VIEW),
  getAccounts
);

router.post(
  "/",
  authorize(PERMISSIONS.ACCOUNT_CREATE),
  createAccount
);

router.post(
  "/dormancy-scan",
  authorize(PERMISSIONS.ACCOUNT_APPROVE),
  runDormancyScan
);

router.get(
  "/:id/balance",
  authorize(PERMISSIONS.ACCOUNT_VIEW),
  getAccountBalance
);

router.get(
  "/:id/statement",
  authorize(PERMISSIONS.ACCOUNT_VIEW),
  getAccountStatement
);

router.get(
  "/:id",
  authorize(PERMISSIONS.ACCOUNT_VIEW),
  getAccountById
);

router.patch(
  "/:id/approve",
  authorize(PERMISSIONS.ACCOUNT_APPROVE),
  approveAccount
);

router.patch(
  "/:id/reject",
  authorize(PERMISSIONS.ACCOUNT_APPROVE),
  rejectAccount
);

router.patch(
  "/:id/reactivate",
  authorize(PERMISSIONS.ACCOUNT_APPROVE),
  reactivateAccount
);

router.patch(
  "/:id/lien",
  authorize(PERMISSIONS.ACCOUNT_UPDATE),
  updateAccountLien
);

router.patch(
  "/:id/nominee",
  authorize(PERMISSIONS.ACCOUNT_UPDATE),
  updateAccountNominee
);

router.post(
  "/:id/close-settle",
  authorize(PERMISSIONS.ACCOUNT_UPDATE),
  closeAndSettleAccount
);

router.patch(
  "/:id/status",
  authorize(PERMISSIONS.ACCOUNT_UPDATE),
  updateAccountStatus
);

export default router;
