import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  exportReportCsv,
  getFinancialStatementsReport,
  getLoansReport,
  getSpreadMarginReport,
  getSummaryReport,
  getTermDepositsReport,
  getTransactionsReport,
} from "../controllers/report.controller.js";

const router = express.Router();

router.use(protect);

router.get("/summary", authorize(PERMISSIONS.REPORT_VIEW), getSummaryReport);
router.get(
  "/transactions",
  authorize(PERMISSIONS.REPORT_VIEW),
  getTransactionsReport
);
router.get(
  "/term-deposits",
  authorize(PERMISSIONS.REPORT_VIEW),
  getTermDepositsReport
);
router.get("/loans", authorize(PERMISSIONS.REPORT_VIEW), getLoansReport);
router.get(
  "/financial-statements",
  authorize(PERMISSIONS.REPORT_VIEW),
  getFinancialStatementsReport
);
router.get(
  "/spread-margin",
  authorize(PERMISSIONS.REPORT_VIEW),
  getSpreadMarginReport
);
router.get(
  "/export/:reportType",
  authorize(PERMISSIONS.REPORT_EXPORT),
  exportReportCsv
);

export default router;
