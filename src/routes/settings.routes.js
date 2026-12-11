import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  getSettings,
  resetSettings,
  updateSettings,
} from "../controllers/settings.controller.js";

const router = express.Router();

router.use(protect);

router.get("/", authorize(PERMISSIONS.SETTINGS_VIEW), getSettings);
router.put("/", authorize(PERMISSIONS.SETTINGS_UPDATE), updateSettings);
router.post("/reset", authorize(PERMISSIONS.SETTINGS_UPDATE), resetSettings);

export default router;
