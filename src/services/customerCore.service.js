import mongoose from "mongoose";
import { PERMISSIONS } from "../config/permissions.js";
import Account from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import { hasRolePermission, resolveUserBranch } from "./branchScope.service.js";
import {
  assertCustomerBranchAccess,
  assertUniqueCustomerIdentifiers,
  assertValidObjectId,
  formatCustomerSafe,
  formatDiffValue,
  KYC_SENSITIVE_FIELDS,
  populateCustomerQuery,
  VALID_LIFECYCLE_STATUSES,
  validateCurrentAddressAndProof,
  validateCustomerTypeAndAge,
} from "./customerHelpers.service.js";
import { getAccountBalancesPaise, LedgerError } from "./ledger.service.js";
import { paiseToRupees } from "../utils/money.js";
import {
  decryptPii,
  isValidAadhaar,
  isValidPan,
  validateOvdDocument,
} from "../utils/piiCrypto.js";

export const checkDuplicateCustomerIdentifiers = async (body = {}) => {
  const { phone, email, aadhaarNumber, panNumber, excludeCustomerId } = body;
  try {
    await assertUniqueCustomerIdentifiers(
      { phone, email, aadhaarNumber, panNumber },
      mongoose.isValidObjectId(excludeCustomerId) ? excludeCustomerId : null
    );
    return {
      duplicate: false,
      message: "No duplicate customer identifiers found.",
    };
  } catch (error) {
    if (error?.statusCode === 409) {
      return {
        duplicate: true,
        message: error.message,
      };
    }
    throw error;
  }
};

export const createCustomerProfile = async ({ body, user }) => {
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
  } = body;

  if (!fullName || !dateOfBirth || !phone) {
    throw new LedgerError("Full name, date of birth and phone are required.", 400);
  }

  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime()) || dob >= new Date()) {
    throw new LedgerError("Please provide a valid date of birth.", 400);
  }

  const { resolvedType: resolvedCustomerType, error: ageTypeError } =
    validateCustomerTypeAndAge({ customerType, dob, guardian });
  if (ageTypeError) {
    throw new LedgerError(ageTypeError, 400);
  }

  const resolvedTaxIdType = taxIdType === "form_60" ? "form_60" : "pan";
  const resolvedPanNumber = resolvedTaxIdType === "form_60" ? undefined : panNumber;

  let resolvedAadhaarNumber = aadhaarNumber
    ? String(aadhaarNumber).replace(/[\s-]/g, "")
    : undefined;
  let resolvedDocNumber = kycDocumentNumber ? String(kycDocumentNumber).trim() : "";

  if (kycDocumentType === "aadhaar") {
    if (resolvedDocNumber && !resolvedAadhaarNumber) {
      resolvedAadhaarNumber = resolvedDocNumber.replace(/[\s-]/g, "");
    } else if (resolvedAadhaarNumber && !resolvedDocNumber) {
      resolvedDocNumber = resolvedAadhaarNumber;
    }
  }

  if (resolvedAadhaarNumber && !isValidAadhaar(resolvedAadhaarNumber)) {
    throw new LedgerError(
      "Aadhaar number must be a valid 12-digit number with valid checksum.",
      400
    );
  }

  if (resolvedPanNumber && !isValidPan(resolvedPanNumber)) {
    throw new LedgerError(
      "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F).",
      400
    );
  }

  const ovdError = validateOvdDocument(kycDocumentType, resolvedDocNumber);
  if (ovdError) {
    throw new LedgerError(ovdError, 400);
  }

  let resolvedDocExpiry = null;
  if (["passport", "driving_license"].includes(kycDocumentType) && kycDocumentExpiry) {
    const exp = new Date(kycDocumentExpiry);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    if (Number.isNaN(exp.getTime()) || exp < todayStart) {
      throw new LedgerError(
        "Primary OVD document expiry date must be today or in the future.",
        400
      );
    }
    resolvedDocExpiry = exp;
  }

  const userBranch = await resolveUserBranch(user);
  const canPickAnyBranch = hasRolePermission(
    user?.role,
    PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES
  );

  let resolvedHomeBranch = homeBranch || null;
  if (resolvedHomeBranch) {
    assertValidObjectId(resolvedHomeBranch, "Invalid homeBranch ID.");
    const branchDoc = await Branch.findOne({
      _id: resolvedHomeBranch,
      status: "active",
    }).lean();
    if (!branchDoc) {
      throw new LedgerError("Active home branch not found.", 404);
    }
    if (!canPickAnyBranch && userBranch && String(branchDoc._id) !== String(userBranch._id)) {
      throw new LedgerError(
        "You can only onboard customers for your assigned branch.",
        403
      );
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
        throw new LedgerError(
          "Home branch is required. Please select an active branch.",
          400
        );
      }
    }
  }

  const addressValidationError = validateCurrentAddressAndProof(
    currentAddress,
    ovdCoversCurrentAddress,
    addressProof
  );
  if (addressValidationError) {
    throw new LedgerError(addressValidationError, 400);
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
    createdBy: user._id,
  });

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return formatCustomerSafe(populated);
};

export const listCustomersForUser = async ({ query, user }) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));
  const skip = (page - 1) * limit;

  const andConditions = [];

  if (query.status) {
    if (!VALID_LIFECYCLE_STATUSES.includes(query.status)) {
      throw new LedgerError("Invalid customer status.", 400);
    }
    andConditions.push({ status: query.status });
  }

  if (query.approvalStatus) {
    if (!["pending", "approved", "rejected"].includes(query.approvalStatus)) {
      throw new LedgerError("Invalid approval status filter.", 400);
    }
    andConditions.push({ approvalStatus: query.approvalStatus });
  }

  if (query.kycStatus) {
    if (!["pending", "verified", "rejected"].includes(query.kycStatus)) {
      throw new LedgerError("Invalid KYC status filter.", 400);
    }
    andConditions.push({ kycStatus: query.kycStatus });
  }

  if (query.customerType) {
    andConditions.push({ customerType: query.customerType });
  }

  if (query.riskCategory) {
    if (!["low", "medium", "high"].includes(query.riskCategory)) {
      throw new LedgerError("Invalid risk category filter.", 400);
    }
    andConditions.push({ riskCategory: query.riskCategory });
  }

  const canViewAll = hasRolePermission(
    user?.role,
    PERMISSIONS.CUSTOMER_VIEW_ALL_BRANCHES
  );

  const summaryScope = {};

  if (!canViewAll) {
    const userBranch = await resolveUserBranch(user);
    if (userBranch) {
      andConditions.push({
        $or: [{ homeBranch: userBranch._id }, { homeBranch: null }],
      });
      summaryScope.$or = [{ homeBranch: userBranch._id }, { homeBranch: null }];
    }
  } else if (query.homeBranch) {
    assertValidObjectId(query.homeBranch, "Invalid homeBranch filter.");
    andConditions.push({ homeBranch: query.homeBranch });
    summaryScope.homeBranch = new mongoose.Types.ObjectId(query.homeBranch);
  }

  if (query.search?.trim()) {
    const search = query.search.trim().slice(0, 100);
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

  return {
    data: customers.map(formatCustomerSafe),
    summary,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const fetchCustomerById = async ({ id, user }) => {
  assertValidObjectId(id);
  const customer = await populateCustomerQuery(Customer.findById(id));
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }
  await assertCustomerBranchAccess(user, customer);
  return formatCustomerSafe(customer);
};

export const fetchCustomer360Summary = async ({ id, user }) => {
  assertValidObjectId(id);

  const customer = await populateCustomerQuery(Customer.findById(id))
    .populate("kycHistory.reviewedBy", "name employeeId")
    .populate("statusChangedBy", "name employeeId");

  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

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

  return {
    customer: formatCustomerSafe(customer),
    accounts: enrichedAccounts,
    fixedDeposits,
    recurringDeposits,
    loans,
  };
};

export const unmaskCustomerPiiData = async ({ id, reasonInput, user }) => {
  assertValidObjectId(id);

  const reason = String(reasonInput || "").trim();
  if (reason.length < 5) {
    throw new LedgerError(
      "A valid audit reason (min 5 characters) is required to unmask PII.",
      400
    );
  }

  const customer = await Customer.findById(id).select(
    "customerCode homeBranch aadhaarNumber panNumber kycDocumentType kycDocumentNumber"
  );

  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  return {
    auditMetadata: {
      unmaskReason: reason,
      customerCode: customer.customerCode,
    },
    data: {
      customerCode: customer.customerCode,
      aadhaarNumber: customer.aadhaarNumber ? decryptPii(customer.aadhaarNumber) : "",
      panNumber: customer.panNumber ? decryptPii(customer.panNumber) : "",
      kycDocumentType: customer.kycDocumentType || "",
      kycDocumentNumber: customer.kycDocumentNumber
        ? decryptPii(customer.kycDocumentNumber)
        : "",
    },
  };
};

const ALLOWED_UPDATE_FIELDS = [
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

export const updateCustomerProfile = async ({ id, body, user }) => {
  assertValidObjectId(id);

  const updates = {};

  for (const field of ALLOWED_UPDATE_FIELDS) {
    if (Object.hasOwn(body, field)) {
      if (
        ["gender", "email", "customerType", "communicationPreference"].includes(field) &&
        (!body[field] || !String(body[field]).trim())
      ) {
        continue;
      }
      updates[field] = body[field];
    }
  }

  if (Object.keys(updates).length === 0) {
    throw new LedgerError("No valid fields provided for update.", 400);
  }

  if (updates.dateOfBirth !== undefined) {
    const dob = new Date(updates.dateOfBirth);
    if (Number.isNaN(dob.getTime()) || dob >= new Date()) {
      throw new LedgerError("Please provide a valid date of birth.", 400);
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
    throw new LedgerError(
      "Aadhaar number must be a valid 12-digit number with valid checksum.",
      400
    );
  }

  if (updates.panNumber && !isValidPan(updates.panNumber)) {
    throw new LedgerError(
      "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F).",
      400
    );
  }

  if (updates.kycDocumentType !== undefined || updates.kycDocumentNumber !== undefined) {
    const docTypeForValidation = updates.kycDocumentType;
    const docNumForValidation = updates.kycDocumentNumber;
    if (docTypeForValidation && docNumForValidation) {
      const ovdErr = validateOvdDocument(docTypeForValidation, docNumForValidation);
      if (ovdErr) {
        throw new LedgerError(ovdErr, 400);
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
        throw new LedgerError(
          "Primary OVD document expiry date must be today or in the future.",
          400
        );
      }
      updates.kycDocumentExpiry = exp;
    }
  }

  const existing = await Customer.findById(id);
  if (!existing) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, existing);

  const effectiveDob = updates.dateOfBirth ?? existing.dateOfBirth;
  const effectiveType = updates.customerType ?? existing.customerType;
  const effectiveGuardian = updates.guardian ?? existing.guardian;
  const { error: ageTypeError } = validateCustomerTypeAndAge({
    customerType: effectiveType,
    dob: new Date(effectiveDob),
    guardian: effectiveGuardian,
  });
  if (ageTypeError) {
    throw new LedgerError(ageTypeError, 400);
  }

  if (Object.hasOwn(updates, "homeBranch")) {
    if (
      existing.homeBranch &&
      String(updates.homeBranch || "") !== String(existing.homeBranch)
    ) {
      throw new LedgerError(
        "Home branch cannot be changed via profile edit. Use the audited Branch Transfer action.",
        400
      );
    }
    if (updates.homeBranch) {
      assertValidObjectId(updates.homeBranch, "Invalid homeBranch ID.");
      const branchDoc = await Branch.findOne({
        _id: updates.homeBranch,
        status: "active",
      }).lean();
      if (!branchDoc) {
        throw new LedgerError("Active home branch not found.", 404);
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
    throw new LedgerError(addressValidationError, 400);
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
      field === "aadhaarNumber" ||
      field === "panNumber" ||
      field === "kycDocumentNumber"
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
        ? JSON.stringify(prevComparable ?? null) ===
          JSON.stringify(nextComparable ?? null)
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

  updates.updatedBy = user._id;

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
        reviewedBy: user._id,
        reviewedAt: new Date(),
        reason: "Automatic re-KYC required after identity/KYC profile update",
        kycMode: existing.kycMode || "",
      },
    };
  }

  const customer = await populateCustomerQuery(
    Customer.findByIdAndUpdate(id, updateOps, {
      new: true,
      runValidators: true,
    })
  );

  return {
    kycWasReset,
    auditMetadata: { changes, kycReset: kycWasReset },
    data: formatCustomerSafe(customer),
  };
};
