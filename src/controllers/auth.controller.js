import bcrypt from "bcryptjs";
import User from "../models/user.model.js";
import Customer from "../models/Customer.js";
import SystemSetting from "../models/SystemSetting.js";
import generateToken from "../utils/generateToken.js";
import { clearAuthCookie, getAuthCookieOptions } from "../utils/authCookie.js";
import { recordAuditEvent } from "../services/audit.service.js";
import { getPermissionsForRole } from "../config/permissions.js";

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

export const validateStrongPassword = (password) => {
  const pwd = String(password || "");
  if (pwd.length < 8 || pwd.length > 72) {
    return "Password must be between 8 and 72 characters.";
  }
  if (!/[A-Z]/.test(pwd) || !/[a-z]/.test(pwd) || !/\d/.test(pwd) || !/[^A-Za-z0-9]/.test(pwd)) {
    return "Password must include uppercase, lowercase, number, and special character.";
  }
  return null;
};

const formatAuthUser = (user) => {
  const isAssociate = Boolean(user.isAssociate || user.role === "associate");
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    employeeId: user.employeeId,
    isAssociate,
    associateMemberId: user.associateMemberId || "",
    branchCode: user.branchCode || "",
    customerId: user.customer || null,
    mustChangePassword: Boolean(user.mustChangePassword),
    lastLogin: user.lastLogin || null,
    permissions: getPermissionsForRole(user.role, { isAssociate }),
  };
};

export const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase().trim(),
    }).select("+password");

    if (!user) {
      await recordAuditEvent({
        module: "auth",
        action: "LOGIN_FAILED",
        method: req.method,
        path: "/api/auth/login",
        statusCode: 401,
        outcome: "failure",
        summary: "Failed login: unknown email",
        ipAddress: req.ip || req.socket?.remoteAddress || "",
        userAgent: req.get("user-agent") || "",
        metadata: { email: email.toLowerCase().trim() },
      });
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    if (user.status !== "active") {
      await recordAuditEvent({
        user,
        module: "auth",
        action: "LOGIN_DENIED_INACTIVE",
        method: req.method,
        path: "/api/auth/login",
        targetId: String(user._id),
        statusCode: 403,
        outcome: "denied",
        summary: `Login denied: account status is ${user.status}`,
        ipAddress: req.ip || req.socket?.remoteAddress || "",
        userAgent: req.get("user-agent") || "",
      });
      return res.status(403).json({
        success: false,
        message: "Your account is not active",
      });
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await recordAuditEvent({
        user,
        module: "auth",
        action: "LOGIN_DENIED_LOCKED",
        method: req.method,
        path: "/api/auth/login",
        targetId: String(user._id),
        statusCode: 423,
        outcome: "denied",
        summary: "Login denied: account temporarily locked due to failed attempts",
        ipAddress: req.ip || req.socket?.remoteAddress || "",
        userAgent: req.get("user-agent") || "",
      });
      return res.status(423).json({
        success: false,
        message: "Account temporarily locked due to multiple failed login attempts. Try again later.",
      });
    }

    if ((user.role === "customer" || user.role === "associate") && user.customer) {
      const customer = await Customer.findById(user.customer)
        .select("status portalEnabled")
        .lean();

      if (!customer || customer.status !== "active" || !customer.portalEnabled) {
        await recordAuditEvent({
          user,
          module: "auth",
          action: "LOGIN_DENIED_PORTAL_DISABLED",
          method: req.method,
          path: "/api/auth/login",
          targetId: String(user._id),
          statusCode: 403,
          outcome: "denied",
          summary: "Customer portal login denied: customer inactive or portal disabled",
          ipAddress: req.ip || req.socket?.remoteAddress || "",
          userAgent: req.get("user-agent") || "",
        });
        return res.status(403).json({
          success: false,
          message: "Customer NetBanking portal access is disabled",
        });
      }
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      const nextAttempts = (user.failedLoginAttempts || 0) + 1;
      user.failedLoginAttempts = nextAttempts;
      if (nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
        user.lockedUntil = new Date(Date.now() + LOCK_DURATION_MS);
      }
      await user.save();

      await recordAuditEvent({
        user,
        module: "auth",
        action: "LOGIN_FAILED",
        method: req.method,
        path: "/api/auth/login",
        targetId: String(user._id),
        statusCode: 401,
        outcome: "failure",
        summary:
          nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS
            ? "Account locked after consecutive failed login attempts"
            : "Failed login: invalid password",
        ipAddress: req.ip || req.socket?.remoteAddress || "",
        userAgent: req.get("user-agent") || "",
      });
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const sysSettings = await SystemSetting.findOne({ configKey: "DEFAULT" })
      .select("compliance.maintenanceMode")
      .lean();
    if (sysSettings?.compliance?.maintenanceMode && user.role !== "super_admin") {
      return res.status(503).json({
        success: false,
        message: "System is currently in maintenance mode. Only super administrators can sign in.",
      });
    }

    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    if (user.role === "associate" && user.customer) {
      user.role = "customer";
      user.isAssociate = true;
    }
    const now = new Date();
    user.lastLogin = now;
    user.lastActiveAt = now;
    await user.save();

    const token = generateToken(user._id, user.tokenVersion || 0);

    await recordAuditEvent({
      user,
      module: "auth",
      action: "LOGIN_SUCCESS",
      method: req.method,
      path: "/api/auth/login",
      targetId: String(user._id),
      statusCode: 200,
      outcome: "success",
      summary: `${user.name} (${user.role}) logged in`,
      ipAddress: req.ip || req.socket?.remoteAddress || "",
      userAgent: req.get("user-agent") || "",
    });

    res.cookie("token", token, getAuthCookieOptions());

    return res.status(200).json({
      success: true,
      message: "Login successful",
      user: formatAuthUser(user),
    });
  } catch (error) {
    console.error("Login error:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Current password and new password are required.",
      });
    }

    const strengthError = validateStrongPassword(newPassword);
    if (strengthError) {
      return res.status(400).json({
        success: false,
        message: strengthError,
      });
    }

    const user = await User.findById(req.user._id).select("+password");
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User account not found.",
      });
    }

    const isCurrentValid = await bcrypt.compare(String(currentPassword), user.password);
    if (!isCurrentValid) {
      return res.status(400).json({
        success: false,
        message: "Current password is incorrect.",
      });
    }

    const isSameAsOld = await bcrypt.compare(String(newPassword), user.password);
    if (isSameAsOld) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from your current password.",
      });
    }

    user.password = await bcrypt.hash(String(newPassword), 10);
    user.mustChangePassword = false;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    const token = generateToken(user._id, user.tokenVersion);
    res.cookie("token", token, getAuthCookieOptions());

    return res.status(200).json({
      success: true,
      message: "Password updated successfully.",
      user: formatAuthUser(user),
    });
  } catch (error) {
    console.error("Change password error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to change password.",
    });
  }
};

export const logout = async (req, res) => {
  await recordAuditEvent({
    user: req.user || null,
    module: "auth",
    action: "LOGOUT",
    method: req.method,
    path: "/api/auth/logout",
    targetId: req.user?._id ? String(req.user._id) : "",
    statusCode: 200,
    outcome: "success",
    summary: `${req.user?.name || "User"} logged out`,
    ipAddress: req.ip || req.socket?.remoteAddress || "",
    userAgent: req.get("user-agent") || "",
  });

  clearAuthCookie(res);

  return res.status(200).json({
    success: true,
    message: "Logout successful",
  });
};

export const getMe = async (req, res) => {
  return res.status(200).json({
    success: true,
    user: formatAuthUser(req.user),
  });
};
