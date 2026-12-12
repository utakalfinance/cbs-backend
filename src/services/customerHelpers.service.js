import crypto from "crypto";
import mongoose from "mongoose";
import { PERMISSIONS } from "../config/permissions.js";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import { hasRolePermission, resolveUserBranch } from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";
import {
  hashPii,
  maskAadhaar,
  maskDocumentNumber,
  maskPan,
} from "../utils/piiCrypto.js";

export const KYC_SENSITIVE_FIELDS = new Set([
  "fullName",
  "fatherOrSpouseName",
  "dateOfBirth",
  "taxIdType",
  "aadhaarNumber",
  "panNumber",
  "kycDocumentType",
  "kycDocumentNumber",
  "kycDocumentExpiry",
  "address",
]);

export const KYC_REVIEW_YEARS_BY_RISK = {
  high: 2,
  medium: 8,
  low: 10,
};

export const VALID_LIFECYCLE_STATUSES = [
  "pending_approval",
  "active",
  "inactive",
  "dormant",
  "frozen",
  "deceased",
  "closed",
];

export const assertCustomerBranchAccess = async (user, customer) => {
  if (hasRolePermission(user?.role, PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES)) {
    return;
  }
  const userBranch = await resolveUserBranch(user);
  if (!userBranch) return;
  const custBranchId = customer?.homeBranch?._id || customer?.homeBranch;
  if (custBranchId && String(custBranchId) !== String(userBranch._id)) {
    throw new LedgerError(
      "Access denied: customer belongs to a different branch.",
      403
    );
  }
};

export const getAgeYears = (dob) => {
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const m = today.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
};

export const validateCustomerTypeAndAge = ({ customerType, dob, guardian }) => {
  const age = getAgeYears(dob);
  const resolvedType =
    customerType || (age < 18 ? "minor" : age >= 60 ? "senior_citizen" : "individual");

  if (age < 18 && resolvedType !== "minor") {
    return {
      error: "Customers under 18 years of age must have Customer Type set to Minor.",
    };
  }

  if (resolvedType === "minor") {
    if (age >= 18) {
      return {
        error: "Minor customer type is only allowed for customers below 18 years of age.",
      };
    }
    if (!guardian?.name?.trim() || !guardian?.relationship?.trim()) {
      return {
        error: "Guardian name and relationship are required for minor customers.",
      };
    }
  }

  if (resolvedType === "senior_citizen" && age < 60) {
    return {
      error:
        "Senior Citizen customer type requires the customer to be 60 years of age or older.",
    };
  }

  return { resolvedType, age, error: null };
};

export const generateTemporaryPortalPassword = () => {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const specials = "@#$%&*!";
  const all = upper + lower + digits + specials;

  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    specials[crypto.randomInt(specials.length)],
  ];
  for (let i = 0; i < 8; i += 1) {
    chars.push(all[crypto.randomInt(all.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
};

export const formatCustomerSafe = (doc) => {
  if (!doc) return null;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };

  const aadhaarMasked =
    obj.aadhaarMasked || (obj.aadhaarNumber ? maskAadhaar(obj.aadhaarNumber) : "");
  const panMasked =
    obj.panMasked || (obj.panNumber ? maskPan(obj.panNumber) : "");
  const kycDocumentMasked =
    obj.kycDocumentMasked ||
    (obj.kycDocumentNumber ? maskDocumentNumber(obj.kycDocumentNumber) : "");

  delete obj.aadhaarNumber;
  delete obj.panNumber;
  delete obj.kycDocumentNumber;
  delete obj.aadhaarHash;
  delete obj.panHash;
  delete obj.phoneHash;

  if (Array.isArray(obj.kycDocuments)) {
    obj.kycDocuments = obj.kycDocuments.map((d) => ({
      _id: d._id,
      docCategory: d.docCategory,
      docType: d.docType,
      maskedNumber: d.maskedNumber || "",
      fileName: d.fileName || "",
      mimeType: d.mimeType || "",
      uploadedBy: d.uploadedBy,
      uploadedAt: d.uploadedAt,
      reviewStatus: d.reviewStatus || "pending",
      reviewedBy: d.reviewedBy || null,
      reviewedAt: d.reviewedAt || null,
      rejectionReason: d.rejectionReason || "",
    }));
  }

  return {
    ...obj,
    aadhaarMasked,
    panMasked,
    kycDocumentMasked,
    hasAadhaar: Boolean(aadhaarMasked),
    hasPan: Boolean(panMasked),
    hasKycDocument: Boolean(obj.kycDocumentType && kycDocumentMasked),
  };
};

export const formatDiffValue = (field, value) => {
  if (value === undefined || value === null || value === "") return "";
  if (field === "aadhaarNumber") return maskAadhaar(value);
  if (field === "panNumber") return maskPan(value);
  if (field === "kycDocumentNumber") return maskDocumentNumber(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
};

export const assertUniqueCustomerIdentifiers = async (
  { phone, email, aadhaarNumber, panNumber },
  excludeCustomerId = null
) => {
  const baseExclude = excludeCustomerId ? { _id: { $ne: excludeCustomerId } } : {};

  if (phone) {
    const phoneHash = hashPii(phone, "phone");
    const phoneClash = await Customer.findOne({
      ...baseExclude,
      $or: [{ phoneHash }, { phone: String(phone).trim() }],
    })
      .select("_id customerCode")
      .lean();
    if (phoneClash) {
      throw new LedgerError(
        `A customer (${phoneClash.customerCode}) with this mobile number already exists.`,
        409
      );
    }
  }

  if (email && String(email).trim()) {
    const normalizedEmail = String(email).trim().toLowerCase();
    const emailClash = await Customer.findOne({
      ...baseExclude,
      email: normalizedEmail,
    })
      .select("_id customerCode")
      .lean();
    if (emailClash) {
      throw new LedgerError(
        `A customer (${emailClash.customerCode}) with this email address already exists.`,
        409
      );
    }
  }

  if (aadhaarNumber) {
    const aadhaarHash = hashPii(aadhaarNumber, "aadhaar");
    const aadhaarClash = await Customer.findOne({
      ...baseExclude,
      aadhaarHash,
    })
      .select("_id customerCode")
      .lean();
    if (aadhaarClash) {
      throw new LedgerError(
        `A customer (${aadhaarClash.customerCode}) with this Aadhaar number already exists.`,
        409
      );
    }
  }

  if (panNumber) {
    const panHash = hashPii(panNumber, "pan");
    const panClash = await Customer.findOne({
      ...baseExclude,
      panHash,
    })
      .select("_id customerCode")
      .lean();
    if (panClash) {
      throw new LedgerError(
        `A customer (${panClash.customerCode}) with this PAN number already exists.`,
        409
      );
    }
  }
};

export const assertNoBlockingProductsForClosure = async (customerId) => {
  const [openAccounts, activeFds, activeRds, activeLoans] = await Promise.all([
    Account.countDocuments({
      customer: customerId,
      status: { $in: ["pending", "active", "frozen"] },
    }),
    FixedDeposit.countDocuments({
      customer: customerId,
      status: "active",
    }),
    RecurringDeposit.countDocuments({
      customer: customerId,
      status: "active",
    }),
    Loan.countDocuments({
      customer: customerId,
      status: { $in: ["applied", "approved", "disbursed"] },
    }),
  ]);

  if (openAccounts > 0 || activeFds > 0 || activeRds > 0 || activeLoans > 0) {
    throw new LedgerError(
      "Cannot close or deactivate customer with open accounts, active term deposits, or active/pending loans. Close or settle all linked products first.",
      400
    );
  }
};

export const populateCustomerQuery = (query) =>
  query
    .populate("user", "name email status lastLogin mustChangePassword")
    .populate("kycVerifiedBy", "name employeeId")
    .populate("approvedBy", "name employeeId")
    .populate("homeBranch", "branchCode branchName")
    .populate("kycDocuments.uploadedBy", "name employeeId")
    .populate("kycDocuments.reviewedBy", "name employeeId");

export const validateCurrentAddressAndProof = (
  currentAddress,
  ovdCoversCurrentAddress,
  addressProof
) => {
  if (currentAddress && currentAddress.sameAsPermanent === false) {
    if (
      !currentAddress.line1?.trim() ||
      !currentAddress.city?.trim() ||
      !currentAddress.state?.trim() ||
      !/^\d{6}$/.test(String(currentAddress.pincode || "").trim())
    ) {
      return "Complete current address (line 1, city, state, and 6-digit PIN code) is required when different from permanent address.";
    }
  }

  if (ovdCoversCurrentAddress === false && !addressProof?.docType?.trim()) {
    return "Secondary current address proof type is required when primary OVD does not cover current address.";
  }

  return null;
};

export const assertValidObjectId = (id, label = "Invalid customer ID.") => {
  if (!mongoose.isValidObjectId(id)) {
    throw new LedgerError(label, 400);
  }
};

export const handleCustomerError = (
  res,
  error,
  {
    logLabel,
    fallbackMessage,
    duplicateMessage = "Duplicate customer identifier (phone, email, Aadhaar, or PAN already registered).",
    unexpectedStatus = 500,
    useErrorMessage = false,
  }
) => {
  if (error instanceof LedgerError || error?.statusCode) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message,
    });
  }

  if (error?.code === 11000) {
    return res.status(409).json({
      success: false,
      message: duplicateMessage,
    });
  }

  if (error?.name === "ValidationError") {
    const firstMessage = Object.values(error.errors)[0]?.message;
    return res.status(400).json({
      success: false,
      message: firstMessage || "Validation failed.",
    });
  }

  if (logLabel) {
    console.error(logLabel, error);
  }
  return res.status(unexpectedStatus).json({
    success: false,
    message: useErrorMessage ? error?.message || fallbackMessage : fallbackMessage,
  });
};
