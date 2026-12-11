import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  createBranch,
  getBranches,
  getBranchById,
  updateBranch,
  updateBranchStatus,
} from "../controllers/branch.controller.js";

const router = express.Router();

router.use(protect);

router.get("/", authorize(PERMISSIONS.BRANCH_VIEW), getBranches);
router.post("/", authorize(PERMISSIONS.BRANCH_CREATE), createBranch);
router.get("/:id", authorize(PERMISSIONS.BRANCH_VIEW), getBranchById);
router.put("/:id", authorize(PERMISSIONS.BRANCH_UPDATE), updateBranch);
router.patch(
  "/:id/status",
  authorize(PERMISSIONS.BRANCH_DELETE),
  updateBranchStatus
);

export default router;
