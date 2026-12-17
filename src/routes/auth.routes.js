import express from "express";

import {
  login,
  logout,
  getMe,
  getPendingCounts,
  changePassword,
  forgotPassword,
  resetPassword,
} from "../controllers/auth.controller.js";

import protect from "../middleware/auth.middleware.js";

const router = express.Router();

router.post("/login", login);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword);
router.post("/logout", protect, logout);
router.post("/change-password", protect, changePassword);
router.get("/me", protect, getMe);
router.get("/pending-counts", protect, getPendingCounts);

export default router;
