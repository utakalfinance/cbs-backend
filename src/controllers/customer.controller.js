import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import Account from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import User from "../models/user.model.js";
import { getAccountBalancesPaise } from "../services/ledger.service.js";
import { paiseToRupees } from "../utils/money.js";
import {
  deleteEncryptedKycDocument,
  readEncryptedKycDocument,
  saveEncryptedKycDocument,
} from "../utils/kycStorage.js";
import { sendPortalTemporaryPasswordEmail } from "../utils/emailService.js";
import {
  decryptPii,
  hashPii,
  isValidAadhaar,
  isValidPan,
  maskAadhaar,
  maskDocumentNumber,
  maskPan,
  validateOvdDocument,
} from "../utils/piiCrypto.js";

const KYC_SENSITIVE_FIELDS = new Set([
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

const KYC_REVIEW_YEARS_BY_RISK = {
  high: 2,
  medium: 8,
  low: 10,
};

const VALID_LIFECYCLE_STATUSES = [
  "pending_approval",
  "active",
  "inactive",
  "dormant",
  "frozen",
  "deceased",
  "closed",
];

const hasRolePermission = (role, permission) => {
  const perms = ROLE_PERMISSIONS[role] || [];
  return perms.includes(permission);
};

const resolveUserBranch = async (user) => {
  const code = user?.branchCode?.trim()?.toUpperCase();
  if (!code) return null;
  return Branch.findOne({ branchCode: code })
    .select("_id branchCode branchName status")
    .lean();
};

const assertBranchAccess = async (user, customer) => {
  if (hasRolePermission(user?.role, PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES)) {
    return;
  }
  const userBranch = await resolveUserBranch(user);
  if (!userBranch) return;
  const custBranchId = customer?.homeBranch?._id || customer?.homeBranch;
  if (custBranchId && String(custBranchId) !== String(userBranch._id)) {
    const err = new Error("Access denied: customer belongs to a different branch.");
    err.statusCode = 403;
    throw err;
  }
};

const getAgeYears = (dob) => {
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
      error: "Senior Citizen customer type requires the customer to be 60 years of age or older.",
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

const formatDiffValue = (field, value) => {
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
      const err = new Error(
        `A customer (${phoneClash.customerCode}) with this mobile number already exists.`
      );
      err.statusCode = 409;
      throw err;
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
      const err = new Error(
        `A customer (${emailClash.customerCode}) with this email address already exists.`
      );
      err.statusCode = 409;
      throw err;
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
      const err = new Error(
        `A customer (${aadhaarClash.customerCode}) with this Aadhaar number already exists.`
      );
      err.statusCode = 409;
      throw err;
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
      const err = new Error(
        `A customer (${panClash.customerCode}) with this PAN number already exists.`
      );
      err.statusCode = 409;
      throw err;
    }
  }
};

const assertNoBlockingProductsForClosure = async (customerId) => {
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
    const err = new Error(
      "Cannot close or deactivate customer with open accounts, active term deposits, or active/pending loans. Close or settle all linked products first."
    );
    err.statusCode = 400;
    throw err;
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

// PRE-CHECK DUPLICATE IDENTIFIERS BEFORE SUBMITTING FORM
export const checkDuplicateCustomer = async (req, res) => {
  try {
    const { phone, email, aadhaarNumber, panNumber, excludeCustomerId } = req.body || {};
    await assertUniqueCustomerIdentifiers(
      { phone, email, aadhaarNumber, panNumber },
      mongoose.isValidObjectId(excludeCustomerId) ? excludeCustomerId : null
    );
    return res.status(200).json({
      success: true,
      duplicate: false,
      message: "No duplicate customer identifiers found.",
    });
  } catch (error) {
    if (error?.statusCode === 409) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: error.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to check duplicate customer identifiers.",
    });
  }
};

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

// CREATE CUSTOMER (STARTS IN PENDING_APPROVAL FOR MAKER-CHECKER)
export const createCustomer = async (req, res) => {
  try {
    const {
      fullName,
      fatherOrSpouseName,
      dateOfBirth,
      gender,
      phone,
      email,
      address,
      currentAddress,
      occupation,
      aadhaarNumber,
      panNumber,
      taxIdType = "pan",
      kycDocumentType,
      kycDocumentNumber,
      kycDocumentExpiry,
      ovdCoversCurrentAddress,
      addressProof,
      homeBranch,
      customerType,
      annualIncomeRange,
      sourceOfFunds,
      riskCategory,
      pepFlag,
      communicationPreference,
      guardian,
      consentAccepted,
    } = req.body;

    if (!fullName || !dateOfBirth || !phone) {
      return res.status(400).json({
        success: false,
        message: "Full name, date of birth and phone are required.",
      });
    }

    const dob = new Date(dateOfBirth);
    if (Number.isNaN(dob.getTime()) || dob >= new Date()) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid date of birth.",
      });
    }

    const { resolvedType: resolvedCustomerType, error: ageTypeError } =
      validateCustomerTypeAndAge({ customerType, dob, guardian });
    if (ageTypeError) {
      return res.status(400).json({
        success: false,
        message: ageTypeError,
      });
    }

    const resolvedTaxIdType = taxIdType === "form_60" ? "form_60" : "pan";
    const resolvedPanNumber = resolvedTaxIdType === "form_60" ? undefined : panNumber;

    let resolvedAadhaarNumber = aadhaarNumber ? String(aadhaarNumber).replace(/[\s-]/g, "") : undefined;
    let resolvedDocNumber = kycDocumentNumber ? String(kycDocumentNumber).trim() : "";

    if (kycDocumentType === "aadhaar") {
      if (resolvedDocNumber && !resolvedAadhaarNumber) {
        resolvedAadhaarNumber = resolvedDocNumber.replace(/[\s-]/g, "");
      } else if (resolvedAadhaarNumber && !resolvedDocNumber) {
        resolvedDocNumber = resolvedAadhaarNumber;
      }
    }

    if (resolvedAadhaarNumber && !isValidAadhaar(resolvedAadhaarNumber)) {
      return res.status(400).json({
        success: false,
        message: "Aadhaar number must be a valid 12-digit number with valid checksum.",
      });
    }

    if (resolvedPanNumber && !isValidPan(resolvedPanNumber)) {
      return res.status(400).json({
        success: false,
        message: "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F).",
      });
    }

    const ovdError = validateOvdDocument(kycDocumentType, resolvedDocNumber);
    if (ovdError) {
      return res.status(400).json({
        success: false,
        message: ovdError,
      });
    }

    let resolvedDocExpiry = null;
    if (["passport", "driving_license"].includes(kycDocumentType) && kycDocumentExpiry) {
      const exp = new Date(kycDocumentExpiry);
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (Number.isNaN(exp.getTime()) || exp < todayStart) {
        return res.status(400).json({
          success: false,
          message: "Primary OVD document expiry date must be today or in the future.",
        });
      }
      resolvedDocExpiry = exp;
    }

    const userBranch = await resolveUserBranch(req.user);
    const canPickAnyBranch = hasRolePermission(
      req.user?.role,
      PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES
    );

    let resolvedHomeBranch = homeBranch || null;
    if (resolvedHomeBranch) {
      if (!mongoose.isValidObjectId(resolvedHomeBranch)) {
        return res.status(400).json({
          success: false,
          message: "Invalid homeBranch ID.",
        });
      }
      const branchDoc = await Branch.findOne({
        _id: resolvedHomeBranch,
        status: "active",
      }).lean();
      if (!branchDoc) {
        return res.status(404).json({
          success: false,
          message: "Active home branch not found.",
        });
      }
      if (!canPickAnyBranch && userBranch && String(branchDoc._id) !== String(userBranch._id)) {
        return res.status(403).json({
          success: false,
          message: "You can only onboard customers for your assigned branch.",
        });
      }
    } else if (userBranch) {
      resolvedHomeBranch = userBranch._id;
    } else {
      const headOffice = await Branch.findOne({
        isHeadOffice: true,
        status: "active",
      })
        .select("_id")
        .lean();
      if (headOffice) {
        resolvedHomeBranch = headOffice._id;
      } else {
        const activeBranchCount = await Branch.countDocuments({ status: "active" });
        if (activeBranchCount > 0) {
          return res.status(400).json({
            success: false,
            message: "Home branch is required. Please select an active branch.",
          });
        }
      }
    }

    const addressValidationError = validateCurrentAddressAndProof(
      currentAddress,
      ovdCoversCurrentAddress,
      addressProof
    );
    if (addressValidationError) {
      return res.status(400).json({
        success: false,
        message: addressValidationError,
      });
    }

    await assertUniqueCustomerIdentifiers({
      phone,
      email,
      aadhaarNumber: resolvedAadhaarNumber,
      panNumber: resolvedPanNumber,
    });

    const customer = await Customer.create({
      fullName,
      fatherOrSpouseName,
      dateOfBirth: dob,
      gender: gender || undefined,
      phone,
      email: email || undefined,
      address,
      currentAddress,
      occupation,
      taxIdType: resolvedTaxIdType,
      aadhaarNumber: resolvedAadhaarNumber,
      panNumber: resolvedPanNumber,
      kycDocumentType,
      kycDocumentNumber: resolvedDocNumber,
      kycDocumentExpiry: resolvedDocExpiry,
      ovdCoversCurrentAddress:
        ovdCoversCurrentAddress === undefined ? true : Boolean(ovdCoversCurrentAddress),
      addressProof,
      homeBranch: resolvedHomeBranch,
      customerType: resolvedCustomerType,
      annualIncomeRange: annualIncomeRange || undefined,
      sourceOfFunds,
      riskCategory: riskCategory || undefined,
      pepFlag: Boolean(pepFlag),
      communicationPreference: communicationPreference || undefined,
      guardian,
      consentAccepted: Boolean(consentAccepted),
      consentAcceptedAt: consentAccepted ? new Date() : null,
      status: "pending_approval",
      approvalStatus: "pending",
      createdBy: req.user._id,
    });

    const populated = await populateCustomerQuery(Customer.findById(customer._id));

    return res.status(201).json({
      success: true,
      message: "Customer onboarded and queued for checker approval.",
      data: formatCustomerSafe(populated),
    });
  } catch (error) {
    if (error?.statusCode === 409) {
      return res.status(409).json({
        success: false,
        message: error.message,
      });
    }

    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Duplicate customer identifier (phone, email, Aadhaar, or PAN already registered).",
      });
    }

    if (error?.name === "ValidationError") {
      const firstMessage = Object.values(error.errors)[0]?.message;
      return res.status(400).json({
        success: false,
        message: firstMessage || "Validation failed.",
      });
    }

    console.error("Create customer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create customer.",
    });
  }
};

// GET ALL CUSTOMERS (BRANCH-SCOPED FOR BRANCH STAFF)
export const getCustomers = async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
  const skip = (page - 1) * limit;

  const andConditions = [];

  if (req.query.status) {
    if (!VALID_LIFECYCLE_STATUSES.includes(req.query.status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid customer status.",
      });
    }
    andConditions.push({ status: req.query.status });
  }

  if (req.query.approvalStatus) {
    if (!["pending", "approved", "rejected"].includes(req.query.approvalStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid approval status filter.",
      });
    }
    andConditions.push({ approvalStatus: req.query.approvalStatus });
  }

  if (req.query.kycStatus) {
    if (!["pending", "verified", "rejected"].includes(req.query.kycStatus)) {
      return res.status(400).json({
        success: false,
        message: "Invalid KYC status filter.",
      });
    }
    andConditions.push({ kycStatus: req.query.kycStatus });
  }

  if (req.query.customerType) {
    andConditions.push({ customerType: req.query.customerType });
  }

  if (req.query.riskCategory) {
    if (!["low", "medium", "high"].includes(req.query.riskCategory)) {
      return res.status(400).json({
        success: false,
        message: "Invalid risk category filter.",
      });
    }
    andConditions.push({ riskCategory: req.query.riskCategory });
  }

  const canViewAll = hasRolePermission(
    req.user?.role,
    PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES
  );

  const summaryScope = {};

  if (!canViewAll) {
    const userBranch = await resolveUserBranch(req.user);
    if (userBranch) {
      andConditions.push({
        $or: [{ homeBranch: userBranch._id }, { homeBranch: null }],
      });
      summaryScope.$or = [{ homeBranch: userBranch._id }, { homeBranch: null }];
    }
  } else if (req.query.homeBranch) {
    if (!mongoose.isValidObjectId(req.query.homeBranch)) {
      return res.status(400).json({
        success: false,
        message: "Invalid homeBranch filter.",
      });
    }
    andConditions.push({ homeBranch: req.query.homeBranch });
    summaryScope.homeBranch = new mongoose.Types.ObjectId(req.query.homeBranch);
  }

  if (req.query.search?.trim()) {
    const search = req.query.search.trim().slice(0, 100);
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    andConditions.push({
      $or: [
        { fullName: { $regex: escaped, $options: "i" } },
        { customerCode: { $regex: escaped, $options: "i" } },
        { phone: { $regex: escaped, $options: "i" } },
      ],
    });
  }

  const filter = andConditions.length ? { $and: andConditions } : {};

  const [customers, total, summaryAgg] = await Promise.all([
    populateCustomerQuery(Customer.find(filter))
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),

    Customer.countDocuments(filter),

    Customer.aggregate([
      { $match: summaryScope },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
          pendingApproval: {
            $sum: { $cond: [{ $eq: ["$status", "pending_approval"] }, 1, 0] },
          },
          kycPending: {
            $sum: { $cond: [{ $eq: ["$kycStatus", "pending"] }, 1, 0] },
          },
          kycVerified: {
            $sum: { $cond: [{ $eq: ["$kycStatus", "verified"] }, 1, 0] },
          },
          kycRejected: {
            $sum: { $cond: [{ $eq: ["$kycStatus", "rejected"] }, 1, 0] },
          },
          highRisk: {
            $sum: { $cond: [{ $eq: ["$riskCategory", "high"] }, 1, 0] },
          },
        },
      },
    ]),
  ]);

  const rawSummary = summaryAgg[0] || {};
  const summary = {
    total: rawSummary.total ?? 0,
    active: rawSummary.active ?? 0,
    pendingApproval: rawSummary.pendingApproval ?? 0,
    kycPending: rawSummary.kycPending ?? 0,
    kycVerified: rawSummary.kycVerified ?? 0,
    kycRejected: rawSummary.kycRejected ?? 0,
    highRisk: rawSummary.highRisk ?? 0,
  };

  res.status(200).json({
    success: true,
    data: customers.map(formatCustomerSafe),
    summary,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  });
};

// GET CUSTOMER BY ID (READ-AUDITED & BRANCH-SCOPED)
export const getCustomerById = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const customer = await populateCustomerQuery(Customer.findById(req.params.id));

  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  res.locals.auditRead = true;
  res.locals.auditMetadata = { customerCode: customer.customerCode };

  res.status(200).json({
    success: true,
    data: formatCustomerSafe(customer),
  });
};

// CUSTOMER 360 SUMMARY (ACCOUNTS, TERM DEPOSITS, LOANS, KYC HISTORY)
export const getCustomer360Summary = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const customer = await populateCustomerQuery(Customer.findById(req.params.id))
    .populate("kycHistory.reviewedBy", "name employeeId")
    .populate("statusChangedBy", "name employeeId");

  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  const [accounts, fixedDeposits, recurringDeposits, loans] = await Promise.all([
    Account.find({ customer: customer._id }).sort({ createdAt: -1 }).lean(),
    FixedDeposit.find({ customer: customer._id })
      .select("fdNumber principalPaise interestRate maturityAmountPaise maturityDate status")
      .sort({ createdAt: -1 })
      .lean(),
    RecurringDeposit.find({ customer: customer._id })
      .select("rdNumber monthlyInstallmentPaise tenureMonths maturityDate status")
      .sort({ createdAt: -1 })
      .lean(),
    Loan.find({ customer: customer._id })
      .select("loanNumber principalPaise outstandingPrincipalPaise emiPaise status")
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const balancesMap = await getAccountBalancesPaise(accounts.map((a) => a._id));
  const enrichedAccounts = accounts.map((acc) => {
    const balancePaise = balancesMap.get(String(acc._id)) || 0;
    return {
      ...acc,
      balancePaise,
      balance: paiseToRupees(balancePaise),
    };
  });

  res.locals.auditRead = true;
  res.locals.auditMetadata = {
    customerCode: customer.customerCode,
    view: "customer_360",
  };

  return res.status(200).json({
    success: true,
    data: {
      customer: formatCustomerSafe(customer),
      accounts: enrichedAccounts,
      fixedDeposits,
      recurringDeposits,
      loans,
    },
  });
};

// AUDITED PII UNMASK (FOR AUTHORIZED ROLES WITH REASON)
export const unmaskCustomerPii = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5) {
    return res.status(400).json({
      success: false,
      message: "A valid audit reason (min 5 characters) is required to unmask PII.",
    });
  }

  const customer = await Customer.findById(req.params.id).select(
    "customerCode homeBranch aadhaarNumber panNumber kycDocumentType kycDocumentNumber"
  );

  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  res.locals.auditMetadata = {
    unmaskReason: reason,
    customerCode: customer.customerCode,
  };

  return res.status(200).json({
    success: true,
    data: {
      customerCode: customer.customerCode,
      aadhaarNumber: customer.aadhaarNumber ? decryptPii(customer.aadhaarNumber) : "",
      panNumber: customer.panNumber ? decryptPii(customer.panNumber) : "",
      kycDocumentType: customer.kycDocumentType || "",
      kycDocumentNumber: customer.kycDocumentNumber
        ? decryptPii(customer.kycDocumentNumber)
        : "",
    },
  });
};

// APPROVE CUSTOMER ONBOARDING (MAKER-CHECKER)
export const approveCustomerOnboarding = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const customer = await Customer.findById(req.params.id);
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  if (customer.approvalStatus !== "pending" && customer.status !== "pending_approval") {
    return res.status(409).json({
      success: false,
      message: "Customer onboarding is not pending approval.",
    });
  }

  if (
    req.user?.role !== "super_admin" &&
    String(customer.createdBy) === String(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      message: "Maker-checker violation: you cannot approve a customer you created.",
    });
  }

  customer.approvalStatus = "approved";
  customer.status = "active";
  customer.approvedBy = req.user._id;
  customer.approvedAt = new Date();
  customer.statusReason = "Onboarding approved";
  customer.statusChangedAt = new Date();
  customer.statusChangedBy = req.user._id;
  customer.updatedBy = req.user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));

  return res.status(200).json({
    success: true,
    message: "Customer onboarding approved and activated.",
    data: formatCustomerSafe(populated),
  });
};

// REJECT CUSTOMER ONBOARDING (MAKER-CHECKER WITH MANDATORY REASON)
export const rejectCustomerOnboarding = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const rejectionReason = String(req.body?.rejectionReason || "").trim();
  if (rejectionReason.length < 5) {
    return res.status(400).json({
      success: false,
      message: "Rejection reason (min 5 characters) is required.",
    });
  }

  const customer = await Customer.findById(req.params.id);
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  if (customer.approvalStatus !== "pending" && customer.status !== "pending_approval") {
    return res.status(409).json({
      success: false,
      message: "Customer onboarding is not pending approval.",
    });
  }

  if (
    req.user?.role !== "super_admin" &&
    String(customer.createdBy) === String(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      message: "Maker-checker violation: you cannot reject a customer you created.",
    });
  }

  customer.approvalStatus = "rejected";
  customer.status = "inactive";
  customer.approvedBy = req.user._id;
  customer.approvedAt = new Date();
  customer.statusReason = rejectionReason.slice(0, 300);
  customer.statusChangedAt = new Date();
  customer.statusChangedBy = req.user._id;
  customer.updatedBy = req.user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));

  return res.status(200).json({
    success: true,
    message: "Customer onboarding rejected.",
    data: formatCustomerSafe(populated),
  });
};

// UPDATE CUSTOMER
export const updateCustomer = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const allowedFields = [
    "fullName",
    "fatherOrSpouseName",
    "dateOfBirth",
    "gender",
    "phone",
    "email",
    "address",
    "currentAddress",
    "occupation",
    "taxIdType",
    "aadhaarNumber",
    "panNumber",
    "kycDocumentType",
    "kycDocumentNumber",
    "kycDocumentExpiry",
    "ovdCoversCurrentAddress",
    "addressProof",
    "homeBranch",
    "customerType",
    "annualIncomeRange",
    "sourceOfFunds",
    "riskCategory",
    "pepFlag",
    "communicationPreference",
    "guardian",
  ];

  const updates = {};

  for (const field of allowedFields) {
    if (Object.hasOwn(req.body, field)) {
      if (
        ["gender", "email", "customerType", "communicationPreference"].includes(field) &&
        (!req.body[field] || !String(req.body[field]).trim())
      ) {
        continue;
      }
      updates[field] = req.body[field];
    }
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({
      success: false,
      message: "No valid fields provided for update.",
    });
  }

  if (updates.dateOfBirth !== undefined) {
    const dob = new Date(updates.dateOfBirth);

    if (Number.isNaN(dob.getTime()) || dob >= new Date()) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid date of birth.",
      });
    }

    updates.dateOfBirth = dob;
  }

  if (updates.taxIdType === "form_60") {
    updates.panNumber = "";
  }

  if (updates.kycDocumentType === "aadhaar") {
    if (updates.kycDocumentNumber && !updates.aadhaarNumber) {
      updates.aadhaarNumber = String(updates.kycDocumentNumber).replace(/[\s-]/g, "");
    } else if (updates.aadhaarNumber && !updates.kycDocumentNumber) {
      updates.kycDocumentNumber = String(updates.aadhaarNumber).replace(/[\s-]/g, "");
    }
  }

  if (updates.aadhaarNumber && !isValidAadhaar(updates.aadhaarNumber)) {
    return res.status(400).json({
      success: false,
      message: "Aadhaar number must be a valid 12-digit number with valid checksum.",
    });
  }

  if (updates.panNumber && !isValidPan(updates.panNumber)) {
    return res.status(400).json({
      success: false,
      message: "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F).",
    });
  }

  if (updates.kycDocumentType !== undefined || updates.kycDocumentNumber !== undefined) {
    const docTypeForValidation = updates.kycDocumentType;
    const docNumForValidation = updates.kycDocumentNumber;
    if (docTypeForValidation && docNumForValidation) {
      const ovdErr = validateOvdDocument(docTypeForValidation, docNumForValidation);
      if (ovdErr) {
        return res.status(400).json({
          success: false,
          message: ovdErr,
        });
      }
    }
  }

  if (updates.kycDocumentExpiry !== undefined) {
    if (!updates.kycDocumentExpiry) {
      updates.kycDocumentExpiry = null;
    } else {
      const exp = new Date(updates.kycDocumentExpiry);
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (Number.isNaN(exp.getTime()) || exp < todayStart) {
        return res.status(400).json({
          success: false,
          message: "Primary OVD document expiry date must be today or in the future.",
        });
      }
      updates.kycDocumentExpiry = exp;
    }
  }

  try {
    const existing = await Customer.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Customer not found.",
      });
    }

    await assertBranchAccess(req.user, existing);

    const effectiveDob = updates.dateOfBirth ?? existing.dateOfBirth;
    const effectiveType = updates.customerType ?? existing.customerType;
    const effectiveGuardian = updates.guardian ?? existing.guardian;
    const { error: ageTypeError } = validateCustomerTypeAndAge({
      customerType: effectiveType,
      dob: new Date(effectiveDob),
      guardian: effectiveGuardian,
    });
    if (ageTypeError) {
      return res.status(400).json({
        success: false,
        message: ageTypeError,
      });
    }

    if (Object.hasOwn(updates, "homeBranch")) {
      if (
        existing.homeBranch &&
        String(updates.homeBranch || "") !== String(existing.homeBranch)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Home branch cannot be changed via profile edit. Use the audited Branch Transfer action.",
        });
      }
      if (updates.homeBranch) {
        if (!mongoose.isValidObjectId(updates.homeBranch)) {
          return res.status(400).json({
            success: false,
            message: "Invalid homeBranch ID.",
          });
        }
        const branchDoc = await Branch.findOne({
          _id: updates.homeBranch,
          status: "active",
        }).lean();
        if (!branchDoc) {
          return res.status(404).json({
            success: false,
            message: "Active home branch not found.",
          });
        }
      }
    }

    const nextCurrentAddress = updates.currentAddress ?? existing.currentAddress;
    const nextOvdCovers =
      updates.ovdCoversCurrentAddress ?? existing.ovdCoversCurrentAddress;
    const nextAddressProof = updates.addressProof ?? existing.addressProof;

    const addressValidationError = validateCurrentAddressAndProof(
      nextCurrentAddress,
      nextOvdCovers,
      nextAddressProof
    );
    if (addressValidationError) {
      return res.status(400).json({
        success: false,
        message: addressValidationError,
      });
    }

    await assertUniqueCustomerIdentifiers(
      {
        phone: updates.phone,
        email: updates.email,
        aadhaarNumber: updates.aadhaarNumber,
        panNumber: updates.panNumber,
      },
      existing._id
    );

    const changes = {};
    let kycFieldModified = false;

    for (const [field, nextVal] of Object.entries(updates)) {
      const prevRaw = existing[field];
      const prevComparable =
        field === "aadhaarNumber" || field === "panNumber" || field === "kycDocumentNumber"
          ? decryptPii(prevRaw)
          : prevRaw instanceof Date
            ? prevRaw.toISOString().slice(0, 10)
            : prevRaw;
      const nextComparable =
        nextVal instanceof Date
          ? nextVal.toISOString().slice(0, 10)
          : field === "panNumber" && typeof nextVal === "string"
            ? nextVal.trim().toUpperCase()
            : nextVal;

      const isEqual =
        typeof prevComparable === "object" || typeof nextComparable === "object"
          ? JSON.stringify(prevComparable ?? null) === JSON.stringify(nextComparable ?? null)
          : String(prevComparable ?? "") === String(nextComparable ?? "");

      if (!isEqual) {
        changes[field] = {
          from: formatDiffValue(field, prevComparable),
          to: formatDiffValue(field, nextComparable),
        };
        if (KYC_SENSITIVE_FIELDS.has(field)) {
          kycFieldModified = true;
        }
      }
    }

    updates.updatedBy = req.user._id;

    let kycWasReset = false;
    const updateOps = { $set: updates };

    if (kycFieldModified && existing.kycStatus !== "pending") {
      kycWasReset = true;
      updates.kycStatus = "pending";
      updates.kycVerifiedBy = null;
      updates.kycVerifiedAt = null;
      updates.kycNextReviewDate = null;
      updates.kycRejectionReason = "";
      updateOps.$push = {
        kycHistory: {
          status: "pending",
          reviewedBy: req.user._id,
          reviewedAt: new Date(),
          reason: "Automatic re-KYC required after identity/KYC profile update",
          kycMode: existing.kycMode || "",
        },
      };
    }

    const customer = await populateCustomerQuery(
      Customer.findByIdAndUpdate(req.params.id, updateOps, {
        new: true,
        runValidators: true,
      })
    );

    res.locals.auditMetadata = {
      changes,
      kycReset: kycWasReset,
    };

    return res.status(200).json({
      success: true,
      message: kycWasReset
        ? "Customer updated. KYC status reset to pending for re-verification."
        : "Customer updated successfully.",
      data: formatCustomerSafe(customer),
    });
  } catch (error) {
    if (error?.statusCode === 403 || error?.statusCode === 409) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Duplicate customer identifier (phone, email, Aadhaar, or PAN already registered).",
      });
    }

    if (error?.name === "ValidationError") {
      const firstMessage = Object.values(error.errors)[0]?.message;
      return res.status(400).json({
        success: false,
        message: firstMessage || "Validation failed.",
      });
    }

    console.error("Update customer error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update customer.",
    });
  }
};

// UPLOAD ENCRYPTED KYC DOCUMENT PROOF
export const uploadCustomerKycDocument = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const {
    docCategory,
    docType,
    maskedNumber = "",
    fileName,
    mimeType,
    contentBase64,
  } = req.body || {};

  if (!docCategory || !docType || !contentBase64) {
    return res.status(400).json({
      success: false,
      message: "docCategory, docType, and file contentBase64 are required.",
    });
  }

  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Customer not found.",
      });
    }

    await assertBranchAccess(req.user, customer);

    const savedFile = await saveEncryptedKycDocument({
      customerCode: customer.customerCode,
      fileName,
      mimeType,
      contentBase64,
    });

    const resolvedCategory =
      docType === "photo"
        ? "photo"
        : docType === "signature"
          ? "signature"
          : docCategory;

    customer.kycDocuments.push({
      docCategory: resolvedCategory,
      docType,
      maskedNumber: String(maskedNumber || "").trim(),
      fileName: savedFile.fileName,
      mimeType: savedFile.mimeType,
      storageKey: savedFile.storageKey,
      uploadedBy: req.user._id,
      uploadedAt: new Date(),
    });

    if (customer.kycStatus === "verified") {
      customer.kycStatus = "pending";
      customer.kycVerifiedBy = null;
      customer.kycVerifiedAt = null;
      customer.kycNextReviewDate = null;
      customer.kycHistory.push({
        status: "pending",
        reviewedBy: req.user._id,
        reviewedAt: new Date(),
        reason: `New KYC document (${docType}) uploaded; re-verification required`,
        kycMode: customer.kycMode || "",
      });
    }

    customer.updatedBy = req.user._id;
    await customer.save();

    res.locals.auditMetadata = {
      customerCode: customer.customerCode,
      docCategory,
      docType,
      fileName: savedFile.fileName,
    };

    const populated = await populateCustomerQuery(Customer.findById(customer._id));
    return res.status(201).json({
      success: true,
      message: "KYC document encrypted and uploaded.",
      data: formatCustomerSafe(populated),
    });
  } catch (error) {
    const statusCode = error?.statusCode || (error?.name === "ValidationError" ? 400 : 400);
    return res.status(statusCode).json({
      success: false,
      message: error.message || "Failed to upload KYC document.",
    });
  }
};

// STREAM / DOWNLOAD ENCRYPTED KYC DOCUMENT (READ-AUDITED)
export const getCustomerKycDocument = async (req, res) => {
  const { id, docId } = req.params;
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer or document ID.",
    });
  }

  const customer = await Customer.findById(id).select("customerCode homeBranch kycDocuments");
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    return res.status(404).json({
      success: false,
      message: "KYC document not found.",
    });
  }

  try {
    const fileBuf = await readEncryptedKycDocument(doc.storageKey);
    res.locals.auditRead = true;
    res.locals.auditMetadata = {
      customerCode: customer.customerCode,
      docId,
      docType: doc.docType,
    };

    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${doc.fileName || "document"}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(fileBuf);
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: "Stored KYC document could not be retrieved.",
    });
  }
};

// DELETE KYC DOCUMENT
export const deleteCustomerKycDocument = async (req, res) => {
  const { id, docId } = req.params;
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer or document ID.",
    });
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  if (
    customer.kycStatus === "verified" &&
    !["super_admin", "branch_manager"].includes(req.user?.role)
  ) {
    return res.status(403).json({
      success: false,
      message: "Only a manager or administrator can delete documents of a KYC-verified customer.",
    });
  }

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    return res.status(404).json({
      success: false,
      message: "KYC document not found.",
    });
  }

  const storageKey = doc.storageKey;
  doc.deleteOne();
  customer.updatedBy = req.user._id;
  await customer.save();
  await deleteEncryptedKycDocument(storageKey);

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return res.status(200).json({
    success: true,
    message: "KYC document removed.",
    data: formatCustomerSafe(populated),
  });
};

// REVIEW INDIVIDUAL KYC DOCUMENT (VERIFY / REJECT WITH MAKER-CHECKER)
export const reviewCustomerKycDocument = async (req, res) => {
  const { id, docId } = req.params;
  const { reviewStatus, rejectionReason = "" } = req.body || {};

  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer or document ID.",
    });
  }

  if (!["verified", "rejected"].includes(reviewStatus)) {
    return res.status(400).json({
      success: false,
      message: "reviewStatus must be verified or rejected.",
    });
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    return res.status(404).json({
      success: false,
      message: "KYC document not found.",
    });
  }

  if (
    req.user?.role !== "super_admin" &&
    doc.uploadedBy &&
    String(doc.uploadedBy) === String(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      message:
        "Maker-checker violation: you cannot review a document you uploaded.",
    });
  }

  if (reviewStatus === "rejected") {
    const cleanReason = String(rejectionReason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A rejection reason (min 5 characters) is required when rejecting a document.",
      });
    }
    doc.reviewStatus = "rejected";
    doc.reviewedBy = req.user._id;
    doc.reviewedAt = new Date();
    doc.rejectionReason = cleanReason.slice(0, 300);

    if (customer.kycStatus === "verified") {
      customer.kycStatus = "pending";
      customer.kycVerifiedBy = null;
      customer.kycVerifiedAt = null;
      customer.kycNextReviewDate = null;
      customer.kycHistory.push({
        status: "pending",
        reviewedBy: req.user._id,
        reviewedAt: new Date(),
        reason: `KYC reset after document (${doc.docType}) was rejected: ${cleanReason}`,
        kycMode: customer.kycMode || "",
      });
    }
  } else {
    doc.reviewStatus = "verified";
    doc.reviewedBy = req.user._id;
    doc.reviewedAt = new Date();
    doc.rejectionReason = "";
  }

  customer.updatedBy = req.user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return res.status(200).json({
    success: true,
    message: `Document marked as ${reviewStatus}.`,
    data: formatCustomerSafe(populated),
  });
};

// CUSTOMER LIFECYCLE TRANSITION (ACTIVE / DORMANT / FROZEN / DECEASED / CLOSED)
export const updateCustomerStatus = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const { status, reason } = req.body || {};
  const allowedTargets = ["active", "dormant", "frozen", "deceased", "closed"];
  if (!allowedTargets.includes(status)) {
    return res.status(400).json({
      success: false,
      message: `status must be one of: ${allowedTargets.join(", ")}.`,
    });
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    return res.status(400).json({
      success: false,
      message: "A valid status change reason (min 5 characters) is required.",
    });
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(req.params.id).session(session);
      if (!customer) {
        const err = new Error("Customer not found.");
        err.statusCode = 404;
        throw err;
      }

      await assertBranchAccess(req.user, customer);

      if (status === "active" && customer.approvalStatus !== "approved") {
        const err = new Error(
          "Customer onboarding must be approved before activating."
        );
        err.statusCode = 400;
        throw err;
      }

      if (status === "closed") {
        await assertNoBlockingProductsForClosure(customer._id);
      }

      const revokePortal = ["frozen", "deceased", "closed"].includes(status);

      customer.status = status;
      customer.statusReason = cleanReason.slice(0, 300);
      customer.statusChangedAt = new Date();
      customer.statusChangedBy = req.user._id;
      customer.updatedBy = req.user._id;
      if (revokePortal) {
        customer.portalEnabled = false;
      }
      await customer.save({ session });

      if (revokePortal && customer.user) {
        await User.findByIdAndUpdate(
          customer.user,
          {
            $set: { status: "inactive" },
            $inc: { tokenVersion: 1 },
          },
          { session }
        );
      }

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return res.status(200).json({
      success: true,
      message: `Customer status updated to ${status}.`,
      data: formatCustomerSafe(updatedCustomer),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to update customer status.",
    });
  } finally {
    await session.endSession();
  }
};

// AUDITED BRANCH TRANSFER FOR CUSTOMER CIF
export const transferCustomerBranch = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const { targetBranchId, reason } = req.body || {};
  if (!targetBranchId || !mongoose.isValidObjectId(targetBranchId)) {
    return res.status(400).json({
      success: false,
      message: "Valid targetBranchId is required.",
    });
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    return res.status(400).json({
      success: false,
      message: "A valid branch transfer reason (min 5 characters) is required.",
    });
  }

  const [customer, targetBranch] = await Promise.all([
    Customer.findById(req.params.id).populate("homeBranch", "branchCode branchName"),
    Branch.findOne({ _id: targetBranchId, status: "active" }).lean(),
  ]);

  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  if (!targetBranch) {
    return res.status(404).json({
      success: false,
      message: "Active target branch not found.",
    });
  }

  if (["closed", "deceased"].includes(customer.status)) {
    return res.status(400).json({
      success: false,
      message: `Cannot transfer branch for a ${customer.status} customer.`,
    });
  }

  if (
    customer.homeBranch &&
    String(customer.homeBranch._id || customer.homeBranch) === String(targetBranch._id)
  ) {
    return res.status(400).json({
      success: false,
      message: "Customer is already assigned to this branch.",
    });
  }

  const fromBranchCode = customer.homeBranch?.branchCode || "UNASSIGNED";
  customer.homeBranch = targetBranch._id;
  customer.statusReason = `Branch transfer (${fromBranchCode} -> ${targetBranch.branchCode}): ${cleanReason}`.slice(0, 300);
  customer.updatedBy = req.user._id;
  await customer.save();

  res.locals.auditMetadata = {
    customerCode: customer.customerCode,
    fromBranch: fromBranchCode,
    toBranch: targetBranch.branchCode,
    reason: cleanReason,
  };

  const populated = await populateCustomerQuery(Customer.findById(customer._id));

  return res.status(200).json({
    success: true,
    message: `Customer transferred to ${targetBranch.branchCode} - ${targetBranch.branchName}.`,
    data: formatCustomerSafe(populated),
  });
};

// DEACTIVATE CUSTOMER
export const deactivateCustomer = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const reason = String(req.body?.reason || "Deactivated by administrator").trim();

  try {
    await assertNoBlockingProductsForClosure(req.params.id);
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      success: false,
      message: err.message,
    });
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(req.params.id).session(session);
      if (!customer) {
        const err = new Error("Customer not found.");
        err.statusCode = 404;
        throw err;
      }

      await assertBranchAccess(req.user, customer);

      customer.status = "inactive";
      customer.portalEnabled = false;
      customer.statusReason = reason.slice(0, 300);
      customer.statusChangedAt = new Date();
      customer.statusChangedBy = req.user._id;
      customer.updatedBy = req.user._id;
      await customer.save({ session });

      if (customer.user) {
        await User.findByIdAndUpdate(
          customer.user,
          {
            $set: { status: "inactive" },
            $inc: { tokenVersion: 1 },
          },
          { session }
        );
      }

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return res.status(200).json({
      success: true,
      message: "Customer deactivated and portal access revoked.",
      data: formatCustomerSafe(updatedCustomer),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to deactivate customer.",
    });
  } finally {
    await session.endSession();
  }
};

// PROVISION OR ISSUE ONE-TIME TEMPORARY PASSWORD FOR CUSTOMER NETBANKING PORTAL
export const provisionCustomerPortalAccess = async (req, res) => {
  const { id } = req.params;
  const { email } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid customer ID." });
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;
    let targetEmail = "";
    let isReset = false;
    const temporaryPassword = generateTemporaryPortalPassword();

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        const err = new Error("Customer not found.");
        err.statusCode = 404;
        throw err;
      }

      isReset = Boolean(customer.user);
      await assertBranchAccess(req.user, customer);

      if (customer.status !== "active") {
        const err = new Error(
          "Portal access can only be enabled for active customers."
        );
        err.statusCode = 400;
        throw err;
      }

      if (customer.kycStatus !== "verified") {
        const err = new Error(
          "Customer KYC must be verified before enabling NetBanking portal access."
        );
        err.statusCode = 400;
        throw err;
      }

      const resolvedEmail = (email?.trim() || customer.email || "")
        .toLowerCase()
        .trim();
      if (!resolvedEmail) {
        const err = new Error(
          "Customer email is required to enable NetBanking portal login."
        );
        err.statusCode = 400;
        throw err;
      }
      targetEmail = resolvedEmail;

      const passwordHash = await bcrypt.hash(temporaryPassword, 10);

      if (customer.user) {
        const existingUser = await User.findById(customer.user).session(
          session
        );
        if (existingUser) {
          if (existingUser.email !== resolvedEmail) {
            const clash = await User.findOne({
              email: resolvedEmail,
              _id: { $ne: existingUser._id },
            }).session(session);
            if (clash) {
              const err = new Error(
                "Email is already registered to another user account."
              );
              err.statusCode = 400;
              throw err;
            }
            existingUser.email = resolvedEmail;
          }
          existingUser.name = customer.fullName;
          existingUser.password = passwordHash;
          existingUser.status = "active";
          existingUser.mustChangePassword = true;
          existingUser.failedLoginAttempts = 0;
          existingUser.lockedUntil = null;
          existingUser.tokenVersion = (existingUser.tokenVersion || 0) + 1;
          await existingUser.save({ session });
        }
      } else {
        const clash = await User.findOne({ email: resolvedEmail }).session(
          session
        );
        if (clash) {
          const err = new Error(
            "Email is already registered to another user account."
          );
          err.statusCode = 400;
          throw err;
        }

        const [portalUser] = await User.create(
          [
            {
              name: customer.fullName,
              email: resolvedEmail,
              password: passwordHash,
              role: "customer",
              customer: customer._id,
              status: "active",
              mustChangePassword: true,
            },
          ],
          { session }
        );
        customer.user = portalUser._id;
      }

      if (!customer.email && resolvedEmail) {
        customer.email = resolvedEmail;
      }
      customer.portalEnabled = true;
      customer.updatedBy = req.user._id;
      await customer.save({ session });

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    const emailResult = await sendPortalTemporaryPasswordEmail({
      to: targetEmail,
      customerName: updatedCustomer.fullName,
      customerCode: updatedCustomer.customerCode,
      temporaryPassword,
      isReset,
    });

    res.locals.auditMetadata = {
      portalAction: "ONE_TIME_TEMPORARY_PASSWORD_ISSUED",
      emailSent: Boolean(emailResult?.delivered),
      emailMode: emailResult?.mode || "unknown",
    };

    if (emailResult?.delivered) {
      return res.status(200).json({
        success: true,
        message: `One-time NetBanking temporary password emailed to ${targetEmail}. Customer must change it on first login.`,
        data: formatCustomerSafe(updatedCustomer),
        emailSent: true,
        deliveredTo: targetEmail,
      });
    }

    return res.status(200).json({
      success: true,
      message:
        "One-time NetBanking temporary password generated. Email delivery is not configured or failed, so share it securely once.",
      data: formatCustomerSafe(updatedCustomer),
      emailSent: false,
      emailReason: emailResult?.reason || "",
      temporaryPassword,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to configure customer portal access.",
    });
  } finally {
    await session.endSession();
  }
};

// ENABLE OR DISABLE CUSTOMER NETBANKING PORTAL ACCESS
export const toggleCustomerPortalStatus = async (req, res) => {
  const { id } = req.params;
  const { portalEnabled } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid customer ID." });
  }

  if (typeof portalEnabled !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "portalEnabled boolean is required.",
    });
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        const err = new Error("Customer not found.");
        err.statusCode = 404;
        throw err;
      }

      await assertBranchAccess(req.user, customer);

      if (!customer.user) {
        const err = new Error(
          "Portal login has not been provisioned for this customer yet."
        );
        err.statusCode = 400;
        throw err;
      }

      if (
        portalEnabled &&
        (customer.status !== "active" ||
          (customer.kycStatus !== "verified" && customer.membershipStatus !== "active"))
      ) {
        const err = new Error(
          "Customer must be active with verified KYC or active paid membership before activating portal access."
        );
        err.statusCode = 400;
        throw err;
      }

      customer.portalEnabled = portalEnabled;
      customer.updatedBy = req.user._id;
      await customer.save({ session });

      await User.findByIdAndUpdate(
        customer.user,
        {
          $set: { status: portalEnabled ? "active" : "inactive" },
          ...(!portalEnabled ? { $inc: { tokenVersion: 1 } } : {}),
        },
        { session }
      );

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return res.status(200).json({
      success: true,
      message: portalEnabled
        ? "Customer portal access enabled."
        : "Customer portal access disabled.",
      data: formatCustomerSafe(updatedCustomer),
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to update customer portal status.",
    });
  } finally {
    await session.endSession();
  }
};

// VERIFY OR REJECT CUSTOMER KYC (WITH MAKER-CHECKER & MANDATORY REJECTION REASON)
export const updateCustomerKycStatus = async (req, res) => {
  const { id } = req.params;
  const { kycStatus, rejectionReason = "", kycMode = "" } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid customer ID." });
  }

  if (!["pending", "verified", "rejected"].includes(kycStatus)) {
    return res.status(400).json({
      success: false,
      message: "kycStatus must be pending, verified, or rejected.",
    });
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    return res
      .status(404)
      .json({ success: false, message: "Customer not found." });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  if (["closed", "deceased", "inactive"].includes(customer.status)) {
    return res.status(400).json({
      success: false,
      message: `Cannot update KYC status for ${customer.status} customer.`,
    });
  }

  const lastMakerId = customer.updatedBy || customer.createdBy;
  if (
    req.user?.role !== "super_admin" &&
    lastMakerId &&
    String(lastMakerId) === String(req.user._id)
  ) {
    return res.status(403).json({
      success: false,
      message:
        "Maker-checker violation: you cannot verify or reject KYC details you created or last modified.",
    });
  }

  if (kycStatus === "verified") {
    const docs = Array.isArray(customer.kycDocuments) ? customer.kycDocuments : [];
    const hasIdentityUpload = docs.some(
      (d) => d.docCategory === "identity" && d.reviewStatus !== "rejected"
    );
    const hasAddressUpload = docs.some(
      (d) => d.docCategory === "address" && d.reviewStatus !== "rejected"
    );

    if (!hasIdentityUpload) {
      return res.status(400).json({
        success: false,
        message:
          "At least one uploaded Identity/OVD proof document is required before verifying KYC.",
      });
    }

    if (customer.ovdCoversCurrentAddress === false && !hasAddressUpload) {
      return res.status(400).json({
        success: false,
        message:
          "An uploaded Current Address proof document is required because the primary OVD does not cover the current address.",
      });
    }

    const hasIdDetails =
      Boolean(customer.aadhaarNumber?.trim() || customer.aadhaarMasked?.trim()) ||
      Boolean(customer.panNumber?.trim() || customer.panMasked?.trim()) ||
      (Boolean(customer.kycDocumentType?.trim()) &&
        Boolean(customer.kycDocumentNumber?.trim() || customer.kycDocumentMasked?.trim()));

    if (!hasIdDetails) {
      return res.status(400).json({
        success: false,
        message:
          "Customer must have Aadhaar, PAN, or OVD identifier details on file before verification.",
      });
    }

    if (customer.kycDocumentExpiry) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (new Date(customer.kycDocumentExpiry) < todayStart) {
        return res.status(400).json({
          success: false,
          message:
            "Primary OVD document has expired. Please collect a renewed document before verifying KYC.",
        });
      }
    }

    const now = new Date();
    for (const d of docs) {
      if (d.reviewStatus === "pending") {
        d.reviewStatus = "verified";
        d.reviewedBy = req.user._id;
        d.reviewedAt = now;
        d.rejectionReason = "";
      }
    }

    const reviewYears = KYC_REVIEW_YEARS_BY_RISK[customer.riskCategory || "low"] || 10;
    const nextReview = new Date();
    nextReview.setFullYear(nextReview.getFullYear() + reviewYears);

    customer.kycStatus = "verified";
    customer.kycVerifiedBy = req.user._id;
    customer.kycVerifiedAt = now;
    customer.kycNextReviewDate = nextReview;
    customer.kycRejectionReason = "";
    if (kycMode) customer.kycMode = kycMode;
  } else if (kycStatus === "rejected") {
    const cleanReason = String(rejectionReason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A rejection reason (min 5 characters) is required when rejecting KYC.",
      });
    }
    customer.kycStatus = "rejected";
    customer.kycVerifiedBy = req.user._id;
    customer.kycVerifiedAt = new Date();
    customer.kycNextReviewDate = null;
    customer.kycRejectionReason = cleanReason.slice(0, 300);
  } else {
    customer.kycStatus = "pending";
    customer.kycVerifiedBy = null;
    customer.kycVerifiedAt = null;
    customer.kycNextReviewDate = null;
    customer.kycRejectionReason = "";
  }

  customer.kycHistory.push({
    status: kycStatus,
    reviewedBy: req.user._id,
    reviewedAt: new Date(),
    reason:
      kycStatus === "rejected"
        ? String(rejectionReason || "").trim()
        : kycStatus === "verified"
          ? "KYC verified"
          : "KYC reset to pending",
    kycMode: customer.kycMode || "",
  });

  customer.updatedBy = req.user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));

  return res.status(200).json({
    success: true,
    message: `Customer KYC status updated to ${kycStatus}.`,
    data: formatCustomerSafe(populated),
  });
};

// ACTIVATE / RECORD PAID MEMBERSHIP (BRANCH WALK-IN OR LEGACY MEMBER)
export const activateCustomerMembership = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
  }

  const feeAmount = Number(req.body?.feeAmount ?? 200);
  if (!Number.isFinite(feeAmount) || feeAmount < 200) {
    return res.status(400).json({
      success: false,
      message: "Membership fee must be at least ₹200.",
    });
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Customer not found.",
    });
  }

  try {
    await assertBranchAccess(req.user, customer);
  } catch (err) {
    return res.status(err.statusCode || 403).json({
      success: false,
      message: err.message,
    });
  }

  if (customer.membershipStatus === "active") {
    return res.status(409).json({
      success: false,
      message: `Customer already has active membership (${customer.membershipId || "verified"}).`,
    });
  }

  const rawMembershipId = String(req.body?.membershipId || "").trim();
  const rawPaymentId = String(req.body?.paymentId || "").trim();

  customer.membershipId =
    rawMembershipId ||
    customer.membershipId ||
    `UF-MEM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  customer.membershipStatus = "active";
  customer.membershipFeeAmount = feeAmount;
  customer.membershipPaymentId =
    rawPaymentId ||
    customer.membershipPaymentId ||
    `BRANCH-FEE-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  customer.membershipPaidAt = new Date();
  customer.membershipSource = customer.membershipSource || "branch";
  customer.updatedBy = req.user._id;

  try {
    await customer.save();
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Membership ID or Payment ID is already assigned to another customer.",
      });
    }
    throw error;
  }

  const populated = await populateCustomerQuery(Customer.findById(customer._id));

  return res.status(200).json({
    success: true,
    message: `Membership activated (${customer.membershipId}).`,
    data: formatCustomerSafe(populated),
  });
};
