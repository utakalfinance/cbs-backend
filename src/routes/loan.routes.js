import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  seedLoanProducts,
  getLoanProducts,
  createLoanProduct,
  updateLoanProduct,
  updateLoanProductStatus,
} from "../controllers/loanProduct.controller.js";
import {
  applyForLoan,
  getLoans,
  getLoanById,
  verifyLoanDocument,
  uploadLoanDocument,
  getLoanDocument,
  approveLoan,
  rejectLoan,
  disburseLoan,
  markOverdueInstallments,
  repayLoanInstallment,
  getLoanRepayments,
  getForeclosureQuote,
  partPrepayLoan,
  forecloseLoan,
  toggleLoanAutoDebit,
  triggerLoanEod,
} from "../controllers/loan.controller.js";

const router = express.Router();

router.use(protect);

// Loan Products
router.get("/products", authorize(PERMISSIONS.LOAN_VIEW), getLoanProducts);
router.post("/products/seed", authorize(PERMISSIONS.LOAN_PRODUCT_MANAGE), seedLoanProducts);
router.post("/products", authorize(PERMISSIONS.LOAN_PRODUCT_MANAGE), createLoanProduct);
router.patch(
  "/products/:id",
  authorize(PERMISSIONS.LOAN_PRODUCT_MANAGE),
  updateLoanProduct
);
router.patch(
  "/products/:id/status",
  authorize(PERMISSIONS.LOAN_PRODUCT_MANAGE),
  updateLoanProductStatus
);

// Loans
router.get("/", authorize(PERMISSIONS.LOAN_VIEW), getLoans);
router.post("/", authorize(PERMISSIONS.LOAN_APPLY), applyForLoan);
router.post("/eod-run", authorize(PERMISSIONS.LOAN_APPROVE), triggerLoanEod);
router.get("/:id", authorize(PERMISSIONS.LOAN_VIEW), getLoanById);
router.get("/:id/repayments", authorize(PERMISSIONS.LOAN_VIEW), getLoanRepayments);
router.post("/:id/documents", authorize(PERMISSIONS.LOAN_APPLY), uploadLoanDocument);
router.get("/:id/documents/:docId", authorize(PERMISSIONS.LOAN_VIEW), getLoanDocument);
router.patch("/:id/verify-document", authorize(PERMISSIONS.LOAN_APPROVE), verifyLoanDocument);
router.patch("/:id/auto-debit", authorize(PERMISSIONS.LOAN_REPAY), toggleLoanAutoDebit);
router.patch("/:id/approve", authorize(PERMISSIONS.LOAN_APPROVE), approveLoan);
router.patch("/:id/reject", authorize(PERMISSIONS.LOAN_APPROVE), rejectLoan);
router.post("/:id/disburse", authorize(PERMISSIONS.LOAN_DISBURSE), disburseLoan);
router.get("/:id/foreclosure-quote", authorize(PERMISSIONS.LOAN_VIEW), getForeclosureQuote);
router.post("/:id/mark-overdue", authorize(PERMISSIONS.LOAN_APPROVE), markOverdueInstallments);
router.post("/:id/repay", authorize(PERMISSIONS.LOAN_REPAY), repayLoanInstallment);
router.post("/:id/part-prepay", authorize(PERMISSIONS.LOAN_REPAY), partPrepayLoan);
router.post("/:id/foreclose", authorize(PERMISSIONS.LOAN_REPAY), forecloseLoan);

export default router;
