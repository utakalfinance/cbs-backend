import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  exportAuditLogsCsv,
  getAuditLogById,
  getAuditLogs,
} from "../controllers/audit.controller.js";

const router = express.Router();

router.use(protect);

router.get("/", authorize(PERMISSIONS.AUDIT_VIEW), getAuditLogs);
router.get(
  "/export",
  authorize(PERMISSIONS.AUDIT_VIEW, PERMISSIONS.REPORT_EXPORT),
  exportAuditLogsCsv
);
router.get("/:id", authorize(PERMISSIONS.AUDIT_VIEW), getAuditLogById);

export default router;
