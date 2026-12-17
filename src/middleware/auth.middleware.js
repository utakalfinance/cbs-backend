import jwt from "jsonwebtoken";
import User from "../models/user.model.js";
import Customer from "../models/Customer.js";
import SystemSetting from "../models/SystemSetting.js";
import { clearAuthCookie } from "../utils/authCookie.js";

const LAST_ACTIVE_THROTTLE_MS = 60 * 1000;

const protect = async (req, res, next) => {
  try {
    const token = req.cookies?.token;

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const [user, settings] = await Promise.all([
      User.findById(decoded.userId),
      SystemSetting.findOne({ configKey: "DEFAULT" })
        .select("compliance.sessionTimeoutMinutes compliance.maintenanceMode")
        .lean(),
    ]);

    if (!user || user.status !== "active") {
      return res.status(401).json({
        success: false,
        message: "Invalid or inactive account",
      });
    }

    if ((decoded.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({
        success: false,
        message: "Session has been revoked. Please login again.",
      });
    }

    const maintenanceMode = Boolean(settings?.compliance?.maintenanceMode);
    const reqUrl = req.originalUrl || req.url || "";
    if (
      maintenanceMode &&
      user.role !== "super_admin" &&
      !reqUrl.startsWith("/api/auth/")
    ) {
      return res.status(503).json({
        success: false,
        message: "System is currently in maintenance mode. Please try again later.",
      });
    }

    const timeoutMinutes = settings?.compliance?.sessionTimeoutMinutes || 60;
    const lastActivity = user.lastActiveAt || user.lastLogin;
    if (
      lastActivity &&
      Date.now() - new Date(lastActivity).getTime() > timeoutMinutes * 60 * 1000
    ) {
      clearAuthCookie(res);
      return res.status(401).json({
        success: false,
        message: "Session expired due to inactivity. Please login again.",
      });
    }

    if (["customer", "associate"].includes(user.role) && user.customer) {
      const customer = await Customer.findById(user.customer)
        .select("status portalEnabled")
        .lean();

      if (!customer || customer.status !== "active" || !customer.portalEnabled) {
        return res.status(403).json({
          success: false,
          message: "Customer NetBanking portal access is disabled.",
        });
      }
    }

    const nowMs = Date.now();
    const forceActivityTouch = reqUrl.includes("/auth/me");
    if (
      forceActivityTouch ||
      !user.lastActiveAt ||
      nowMs - new Date(user.lastActiveAt).getTime() > LAST_ACTIVE_THROTTLE_MS
    ) {
      await User.updateOne(
        { _id: user._id },
        { $set: { lastActiveAt: new Date(nowMs) } }
      );
    }

    req.sessionTimeoutMinutes = timeoutMinutes;
    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired session",
    });
  }
};

export default protect;
