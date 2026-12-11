import AuditLog from "../models/AuditLog.js";
import { LedgerError } from "./ledger.service.js";
import {
  isEncryptedPii,
  maskAadhaar,
  maskDocumentNumber,
  maskEmail,
  maskPan,
  maskPhone,
} from "../utils/piiCrypto.js";

const SENSITIVE_KEYS = new Set([
  "password",
  "newpassword",
  "confirmpassword",
  "token",
  "jwt",
  "cookie",
  "authorization",
  "secret",
  "contentbase64",
]);

const MODULE_MAP = {
  auth: "auth",
  customers: "customers",
  members: "members",
  accounts: "accounts",
  transactions: "transactions",
  deposits: "deposits",
  withdrawals: "withdrawals",
  transfers: "transfers",
  beneficiaries: "beneficiaries",
  gl: "gl",
  "term-deposits": "term_deposits",
  loans: "loans",
  employees: "employees",
  branches: "branches",
  reports: "reports",
  audit: "audit",
  settings: "settings",
  portal: "portal",
  integrations: "integrations",
};

export const sanitizeAuditPayload = (input, depth = 0) => {
  if (input === null || input === undefined) return undefined;
  if (depth > 3) return "[truncated]";
  if (typeof input !== "object") {
    if (typeof input === "string" && input.length > 300) {
      return `${input.slice(0, 300)}...`;
    }
    return input;
  }

  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeAuditPayload(item, depth + 1));
  }

  const out = {};
  for (const [key, val] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEYS.has(lower)) {
      out[key] = "[REDACTED]";
    } else if (typeof val === "string" && isEncryptedPii(val)) {
      out[key] = "[ENCRYPTED]";
    } else if (lower === "aadhaarnumber" && typeof val === "string" && val.length >= 4) {
      out[key] = maskAadhaar(val);
    } else if (lower === "pannumber" && typeof val === "string" && val.length >= 4) {
      out[key] = maskPan(val);
    } else if (lower === "kycdocumentnumber" && typeof val === "string" && val.length >= 1) {
      out[key] = maskDocumentNumber(val);
    } else if ((lower === "phone" || lower === "mobile") && typeof val === "string" && val.length >= 4) {
      out[key] = maskPhone(val);
    } else if (lower === "email" && typeof val === "string" && val.includes("@")) {
      out[key] = maskEmail(val);
    } else {
      out[key] = sanitizeAuditPayload(val, depth + 1);
    }
  }
  return out;
};

export const deriveModuleAndAction = (method, rawPath = "") => {
  const cleanPath = rawPath.split("?")[0];
  const segments = cleanPath.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const first = segments[0] || "system";
  const module = MODULE_MAP[first] || "system";

  const meaningful = segments.filter(
    (seg) => !/^[0-9a-fA-F]{24}$/.test(seg)
  );
  const tail = meaningful.slice(0, 3).join("_").replaceAll("-", "_").toUpperCase();
  const action = `${method.toUpperCase()}_${tail || "ROOT"}`.slice(0, 120);

  return { module, action, cleanPath };
};

export const extractTargetId = (req, responseData) => {
  if (req?.params?.id) return String(req.params.id);
  const dataId =
    responseData?.data?._id ||
    responseData?.customer?._id ||
    responseData?.account?._id ||
    responseData?.transaction?._id ||
    responseData?.employee?._id ||
    responseData?.branch?._id;
  return dataId ? String(dataId) : "";
};

export const recordAuditEvent = async ({
  user = null,
  module = "system",
  action,
  method = "SYSTEM",
  path = "/",
  targetId = "",
  statusCode = 200,
  outcome = "success",
  summary = "",
  ipAddress = "",
  userAgent = "",
  metadata = {},
}) => {
  try {
    await AuditLog.create({
      actor: user?._id || user?.id || null,
      actorName: user?.name || metadata?.email || "Anonymous",
      actorEmail: user?.email || metadata?.email || "",
      actorRole: user?.role || "anonymous",
      actorEmployeeId: user?.employeeId || "",
      module,
      action,
      method,
      path,
      targetId,
      statusCode,
      outcome,
      summary: String(summary || "").slice(0, 500),
      ipAddress: String(ipAddress || ""),
      userAgent: String(userAgent || "").slice(0, 300),
      metadata: sanitizeAuditPayload(metadata) || {},
    });
  } catch (err) {
    console.error("Failed to persist audit log:", err.message);
  }
};

const buildDateFilter = (fromDate, toDate) => {
  if (!fromDate && !toDate) return undefined;
  const range = {};
  if (fromDate) {
    const start = new Date(fromDate);
    if (Number.isNaN(start.getTime())) {
      throw new LedgerError("Invalid fromDate filter", 400);
    }
    start.setUTCHours(0, 0, 0, 0);
    range.$gte = start;
  }
  if (toDate) {
    const end = new Date(toDate);
    if (Number.isNaN(end.getTime())) {
      throw new LedgerError("Invalid toDate filter", 400);
    }
    end.setUTCHours(23, 59, 59, 999);
    range.$lte = end;
  }
  if (range.$gte && range.$lte && range.$gte > range.$lte) {
    throw new LedgerError("fromDate cannot be after toDate", 400);
  }
  return range;
};

export const queryAuditLogs = async ({
  module,
  outcome,
  actorRole,
  search,
  fromDate,
  toDate,
  page = 1,
  limit = 20,
  exportAll = false,
} = {}) => {
  const filter = {};
  if (module?.trim()) filter.module = module.trim();
  if (outcome?.trim()) filter.outcome = outcome.trim();
  if (actorRole?.trim()) filter.actorRole = actorRole.trim();

  const dateRange = buildDateFilter(fromDate, toDate);
  if (dateRange) filter.createdAt = dateRange;

  if (search?.trim()) {
    const regex = { $regex: search.trim(), $options: "i" };
    filter.$or = [
      { action: regex },
      { actorName: regex },
      { actorEmail: regex },
      { actorEmployeeId: regex },
      { summary: regex },
      { path: regex },
      { targetId: regex },
    ];
  }

  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

  const query = AuditLog.find(filter)
    .populate("actor", "name email employeeId role branchCode")
    .sort({ createdAt: -1 });

  if (exportAll) {
    query.limit(2000);
  } else {
    query.skip((safePage - 1) * safeLimit).limit(safeLimit);
  }

  const [total, logs, summaryAgg] = await Promise.all([
    AuditLog.countDocuments(filter),
    query.lean(),
    AuditLog.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$outcome",
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const outcomeCounts = { success: 0, failure: 0, denied: 0 };
  for (const row of summaryAgg) {
    if (outcomeCounts[row._id] !== undefined) {
      outcomeCounts[row._id] = row.count;
    }
  }

  return {
    logs,
    summary: { total, ...outcomeCounts },
    pagination: {
      total,
      page: safePage,
      limit: safeLimit,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};
