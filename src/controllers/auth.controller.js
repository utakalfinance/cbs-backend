import crypto from "crypto";
import bcrypt from "bcryptjs";
import User from "../models/user.model.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import Withdrawal from "../models/Withdrawal.js";
import Loan from "../models/Loan.js";
import SystemSetting from "../models/SystemSetting.js";
import generateToken from "../utils/generateToken.js";
import { clearAuthCookie, getAuthCookieOptions } from "../utils/authCookie.js";
import { sendPasswordResetOtpEmail } from "../utils/emailService.js";
import { recordAuditEvent } from "../services/audit.service.js";
import {
  buildAccountBranchFilter,
  resolveUserBranch,
} from "../services/branchScope.service.js";
import { getPermissionsForRole, PERMISSIONS } from "../config/permissions.js";

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

const OTP_EXPIRY_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_VERIFY_ATTEMPTS = 5;
const passwordResetOtpStore = new Map();

const hashResetOtp = (email, otp) =>
  crypto
    .createHash("sha256")
    .update(`${String(email).toLowerCase().trim()}:${String(otp).trim()}`)
    .digest("hex");

const pruneExpiredResetOtps = () => {
  const now = Date.now();
  for (const [key, entry] of passwordResetOtpStore.entries()) {
    if (entry.expiresAt <= now) {
      passwordResetOtpStore.delete(key);
    }
  }
};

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

const formatAuthUser = (user, sessionTimeoutMinutes = 60) => {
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
    sessionTimeoutMinutes: Number(sessionTimeoutMinutes) || 60,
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
      .select("compliance.maintenanceMode compliance.sessionTimeoutMinutes")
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
      user: formatAuthUser(
        user,
        sysSettings?.compliance?.sessionTimeoutMinutes || 60
      ),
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
      user: formatAuthUser(user, req.sessionTimeoutMinutes || 60),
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
    user: formatAuthUser(req.user, req.sessionTimeoutMinutes || 60),
  });
};

export const getPendingCounts = async (req, res) => {
  try {
    const user = req.user;
    if (!user || ["customer", "associate"].includes(user.role)) {
      return res.status(200).json({
        success: true,
        data: { deposits: 0, withdrawals: 0, reversals: 0, kyc: 0, loans: 0, total: 0 },
      });
    }

    const perms = new Set(getPermissionsForRole(user.role, { isAssociate: user.isAssociate }));
    const hasAny = (...list) => perms.has("*") || list.some((p) => perms.has(p));

    const canDeposits = hasAny(PERMISSIONS.DEPOSIT_APPROVE, PERMISSIONS.DEPOSIT_VIEW);
    const canWithdrawals = hasAny(PERMISSIONS.WITHDRAWAL_APPROVE, PERMISSIONS.WITHDRAWAL_VIEW);
    const canDepReversal = hasAny(PERMISSIONS.DEPOSIT_REVERSE);
    const canWdReversal = hasAny(PERMISSIONS.WITHDRAWAL_REVERSE);
    const canKyc = hasAny(PERMISSIONS.CUSTOMER_KYC_VERIFY, PERMISSIONS.CUSTOMER_VIEW);
    const canLoans = hasAny(PERMISSIONS.LOAN_APPROVE, PERMISSIONS.LOAN_VIEW);

    const [accBranchFilter, userBranch] = await Promise.all([
      canDeposits || canWithdrawals || canDepReversal || canWdReversal
        ? buildAccountBranchFilter(user)
        : Promise.resolve({}),
      canKyc && !hasAny(PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES)
        ? resolveUserBranch(user)
        : Promise.resolve(null),
    ]);

    const custFilter = { kycStatus: "pending" };
    if (userBranch) {
      custFilter.$or = [{ homeBranch: userBranch._id }, { homeBranch: null }];
    }

    const [deposits, withdrawals, depReversals, wdReversals, kyc, loans] =
      await Promise.all([
        canDeposits
          ? Deposit.countDocuments({
              ...accBranchFilter,
              status: { $in: ["pending", "verified"] },
            })
          : Promise.resolve(0),
        canWithdrawals
          ? Withdrawal.countDocuments({
              ...accBranchFilter,
              status: "pending",
            })
          : Promise.resolve(0),
        canDepReversal
          ? Deposit.countDocuments({
              ...accBranchFilter,
              status: "approved",
              reversalStatus: "pending",
            })
          : Promise.resolve(0),
        canWdReversal
          ? Withdrawal.countDocuments({
              ...accBranchFilter,
              status: "approved",
              reversalStatus: "pending",
            })
          : Promise.resolve(0),
        canKyc ? Customer.countDocuments(custFilter) : Promise.resolve(0),
        canLoans
          ? Loan.countDocuments({ status: "applied" })
          : Promise.resolve(0),
      ]);

    const reversals = depReversals + wdReversals;
    const total = deposits + withdrawals + reversals + kyc + loans;

    return res.status(200).json({
      success: true,
      data: { deposits, withdrawals, reversals, kyc, loans, total },
    });
  } catch (error) {
    console.error("Pending counts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load pending approval counts.",
    });
  }
};

export const forgotPassword = async (req, res) => {
  try {
    const cleanEmail = String(req.body?.email || "").toLowerCase().trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid registered email address.",
      });
    }

    pruneExpiredResetOtps();

    const existing = passwordResetOtpStore.get(cleanEmail);
    if (existing && Date.now() - existing.lastSentAt < OTP_RESEND_COOLDOWN_MS) {
      const waitSec = Math.ceil(
        (OTP_RESEND_COOLDOWN_MS - (Date.now() - existing.lastSentAt)) / 1000
      );
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSec} seconds before requesting another OTP.`,
      });
    }

    const genericSuccess = {
      success: true,
      message:
        "If an active account is registered with this email, a 6-digit OTP has been sent.",
    };

    const user = await User.findOne({ email: cleanEmail })
      .select("name email role status customer")
      .lean();

    if (!user || user.status !== "active") {
      return res.status(200).json(genericSuccess);
    }

    if ((user.role === "customer" || user.role === "associate") && user.customer) {
      const customer = await Customer.findById(user.customer)
        .select("status portalEnabled")
        .lean();
      if (!customer || customer.status !== "active" || !customer.portalEnabled) {
        return res.status(200).json(genericSuccess);
      }
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const now = Date.now();

    passwordResetOtpStore.set(cleanEmail, {
      otpHash: hashResetOtp(cleanEmail, otp),
      expiresAt: now + OTP_EXPIRY_MS,
      lastSentAt: now,
      attempts: 0,
      userId: String(user._id),
    });

    const mailResult = await sendPasswordResetOtpEmail({
      to: user.email,
      name: user.name || "Valued User",
      otp,
      expiryMinutes: Math.round(OTP_EXPIRY_MS / 60000),
    });

    if (!mailResult?.delivered) {
      passwordResetOtpStore.delete(cleanEmail);
      return res.status(503).json({
        success: false,
        message:
          "Unable to send OTP email right now. Please try again later or contact your branch.",
      });
    }

    await recordAuditEvent({
      user,
      module: "auth",
      action: "PASSWORD_RESET_OTP_SENT",
      method: req.method,
      path: "/api/auth/forgot-password",
      targetId: String(user._id),
      statusCode: 200,
      outcome: "success",
      summary: `Password reset OTP dispatched to ${user.email}`,
      ipAddress: req.ip || req.socket?.remoteAddress || "",
      userAgent: req.get("user-agent") || "",
    });

    return res.status(200).json(genericSuccess);
  } catch (error) {
    console.error("Forgot password error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to process password reset request.",
    });
  }
};

export const resetPassword = async (req, res) => {
  try {
    const cleanEmail = String(req.body?.email || "").toLowerCase().trim();
    const cleanOtp = String(req.body?.otp || "").trim();
    const newPassword = String(req.body?.newPassword || "");

    if (!cleanEmail || !/^\d{6}$/.test(cleanOtp) || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Valid email, 6-digit OTP, and new password are required.",
      });
    }

    const strengthError = validateStrongPassword(newPassword);
    if (strengthError) {
      return res.status(400).json({
        success: false,
        message: strengthError,
      });
    }

    pruneExpiredResetOtps();

    const record = passwordResetOtpStore.get(cleanEmail);
    if (!record || record.expiresAt <= Date.now()) {
      passwordResetOtpStore.delete(cleanEmail);
      return res.status(400).json({
        success: false,
        message: "OTP has expired or is invalid. Please request a new OTP.",
      });
    }

    const candidateHash = Buffer.from(hashResetOtp(cleanEmail, cleanOtp), "hex");
    const storedHash = Buffer.from(record.otpHash, "hex");
    const isValidOtp =
      candidateHash.length === storedHash.length &&
      crypto.timingSafeEqual(candidateHash, storedHash);

    if (!isValidOtp) {
      record.attempts += 1;
      if (record.attempts >= OTP_MAX_VERIFY_ATTEMPTS) {
        passwordResetOtpStore.delete(cleanEmail);
        return res.status(400).json({
          success: false,
          message: "Too many invalid OTP attempts. Please request a new OTP.",
        });
      }
      return res.status(400).json({
        success: false,
        message: `Invalid OTP. ${OTP_MAX_VERIFY_ATTEMPTS - record.attempts} attempt(s) remaining.`,
      });
    }

    const user = await User.findById(record.userId).select("+password");
    if (!user || user.status !== "active") {
      passwordResetOtpStore.delete(cleanEmail);
      return res.status(400).json({
        success: false,
        message: "Unable to reset password for this account.",
      });
    }

    const isSameAsOld = await bcrypt.compare(newPassword, user.password);
    if (isSameAsOld) {
      return res.status(400).json({
        success: false,
        message: "New password must be different from your current password.",
      });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    passwordResetOtpStore.delete(cleanEmail);

    await recordAuditEvent({
      user,
      module: "auth",
      action: "PASSWORD_RESET_SUCCESS",
      method: req.method,
      path: "/api/auth/reset-password",
      targetId: String(user._id),
      statusCode: 200,
      outcome: "success",
      summary: `${user.name} reset password via Email OTP`,
      ipAddress: req.ip || req.socket?.remoteAddress || "",
      userAgent: req.get("user-agent") || "",
    });

    return res.status(200).json({
      success: true,
      message: "Password reset successful. Please sign in with your new password.",
    });
  } catch (error) {
    console.error("Reset password error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reset password.",
    });
  }
};
