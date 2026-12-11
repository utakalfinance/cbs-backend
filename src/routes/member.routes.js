import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  getWebsiteMemberById,
  getWebsiteMembers,
  syncSingleWebsiteMemberById,
  triggerWebsiteMemberSync,
} from "../controllers/member.controller.js";

const router = express.Router();

router.use(protect);

router.get("/", authorize(PERMISSIONS.MEMBER_VIEW), getWebsiteMembers);
router.post("/sync", authorize(PERMISSIONS.MEMBER_SYNC), triggerWebsiteMemberSync);
router.get("/:id", authorize(PERMISSIONS.MEMBER_VIEW), getWebsiteMemberById);
router.post(
  "/:id/sync",
  authorize(PERMISSIONS.MEMBER_SYNC),
  syncSingleWebsiteMemberById
);

export default router;
