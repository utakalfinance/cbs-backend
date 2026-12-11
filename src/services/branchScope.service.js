import crypto from "crypto";
import mongoose from "mongoose";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import Account from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import SystemSetting from "../models/SystemSetting.js";
import { LedgerError } from "./ledger.service.js";

const DEFAULT_LIMITS = {
  dailyWithdrawalLimitPaise: 20000000, // ₹2,00,000
  maxSingleWithdrawalPaise: 10000000, // ₹1,00,000
  dailyTransferLimitPaise: 50000000, // ₹5,00,000
  maxSingleTransferPaise: 20000000, // ₹2,00,000
  minimumSavingsBalancePaise: 100000, // ₹1,000
  makerCheckerMandatory: true,
};

export const hasRolePermission = (role, permission) => {
  const perms = ROLE_PERMISSIONS[role] || [];
  return perms.includes(permission);
};

export const canBypassBranchScope = (user) => {
  if (!user) return false;
  if (user.role === "super_admin" || user.role === "customer") return true;
  return (
    hasRolePermission(user.role, PERMISSIONS.TRANSACTION_VIEW_ALL_BRANCHES) ||
    hasRolePermission(user.role, PERMISSIONS.ACCOUNT_VIEW_ALL_BRANCHES)
  );
};

export const resolveUserBranch = async (user, session = null) => {
  const code = user?.branchCode?.trim()?.toUpperCase();
  if (!code) return null;
  const query = Branch.findOne({ branchCode: code })
    .select("_id branchCode branchName status")
    .lean();
  if (session) query.session(session);
  return query;
};

export const getBranchScopedAccountIds = async (user, session = null) => {
  if (canBypassBranchScope(user)) return null;
  const userBranch = await resolveUserBranch(user, session);
  if (!userBranch) return null;

  const custQuery = Customer.find({ homeBranch: userBranch._id }).distinct("_id");
  if (session) custQuery.session(session);
  const branchCustomerIds = await custQuery;

  const accQuery = Account.find({
    $or: [
      { branch: userBranch._id },
      { branch: null, customer: { $in: branchCustomerIds } },
    ],
  }).distinct("_id");
  if (session) accQuery.session(session);
  return accQuery;
};

export const buildAccountBranchFilter = async (
  user,
  fieldNames = ["account"],
  session = null
) => {
  const accountIds = await getBranchScopedAccountIds(user, session);
  if (accountIds === null) return {};

  if (fieldNames.length === 1) {
    return { [fieldNames[0]]: { $in: accountIds } };
  }
  return {
    $or: fieldNames.map((field) => ({ [field]: { $in: accountIds } })),
  };
};

export const assertAccountInUserBranch = async (
  user,
  accountOrId,
  session = null
) => {
  if (canBypassBranchScope(user)) return;
  const userBranch = await resolveUserBranch(user, session);
  if (!userBranch) return;

  let account = accountOrId;
  if (
    !account ||
    typeof account === "string" ||
    account instanceof mongoose.Types.ObjectId
  ) {
    const q = Account.findById(accountOrId)
      .select("branch customer")
      .populate("customer", "homeBranch")
      .lean();
    if (session) q.session(session);
    account = await q;
  } else if (account.customer && typeof account.customer !== "object") {
    const q = Account.findById(account._id)
      .select("branch customer")
      .populate("customer", "homeBranch")
      .lean();
    if (session) q.session(session);
    account = await q;
  }

  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  const accBranchId = account.branch?._id || account.branch;
  const custBranchId =
    account.customer?.homeBranch?._id || account.customer?.homeBranch;
  const effectiveBranchId = accBranchId || custBranchId;

  if (effectiveBranchId && String(effectiveBranchId) !== String(userBranch._id)) {
    throw new LedgerError(
      "Access denied: this account belongs to a different branch.",
      403
    );
  }
};

export const getEffectiveSystemLimits = async (session = null) => {
  const query = SystemSetting.findOne({ configKey: "DEFAULT" })
    .select("limits")
    .lean();
  if (session) query.session(session);
  const settings = await query;
  const limits = settings?.limits || {};

  const resolveEnvOrSetting = (settingVal, envKey, fallback) => {
    if (Number.isSafeInteger(settingVal) && settingVal >= 0) {
      return settingVal;
    }
    const envVal = Number(process.env[envKey]);
    return Number.isSafeInteger(envVal) && envVal > 0 ? envVal : fallback;
  };

  return {
    dailyWithdrawalLimitPaise: resolveEnvOrSetting(
      limits.dailyWithdrawalLimitPaise,
      "DAILY_WITHDRAWAL_LIMIT_PAISE",
      DEFAULT_LIMITS.dailyWithdrawalLimitPaise
    ),
    maxSingleWithdrawalPaise: resolveEnvOrSetting(
      limits.maxSingleWithdrawalPaise,
      "MAX_SINGLE_WITHDRAWAL_PAISE",
      DEFAULT_LIMITS.maxSingleWithdrawalPaise
    ),
    dailyTransferLimitPaise: resolveEnvOrSetting(
      limits.dailyTransferLimitPaise,
      "DAILY_TRANSFER_LIMIT_PAISE",
      DEFAULT_LIMITS.dailyTransferLimitPaise
    ),
    maxSingleTransferPaise: resolveEnvOrSetting(
      limits.maxSingleTransferPaise,
      "MAX_SINGLE_TRANSFER_PAISE",
      DEFAULT_LIMITS.maxSingleTransferPaise
    ),
    minimumSavingsBalancePaise: resolveEnvOrSetting(
      limits.minimumSavingsBalancePaise,
      "MINIMUM_SAVINGS_BALANCE_PAISE",
      DEFAULT_LIMITS.minimumSavingsBalancePaise
    ),
    makerCheckerMandatory:
      typeof limits.makerCheckerMandatory === "boolean"
        ? limits.makerCheckerMandatory
        : DEFAULT_LIMITS.makerCheckerMandatory,
  };
};

export const computePayloadHash = (payload = {}) =>
  crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
