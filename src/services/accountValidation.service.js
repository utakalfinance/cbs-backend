import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import SavingsProduct from "../models/SavingsProduct.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  getEffectiveSystemLimits,
  hasRolePermission,
  resolveUserBranch,
} from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";
import { maskEmail, maskPhone } from "../utils/piiCrypto.js";

export const ACCOUNT_TYPES = [
  "savings",
  "current",
  "fixed_deposit",
  "recurring_deposit",
];

export const MANUAL_ACCOUNT_TYPES = ["savings", "current"];
export const ACCOUNT_MODES = ["single", "joint", "minor", "corporate"];
export const JOINT_MODES_OF_OPERATION = [
  "either_or_survivor",
  "former_or_survivor",
  "jointly",
  "anyone_or_survivor",
];
export const CORPORATE_MODES_OF_OPERATION = [
  "sole_proprietor",
  "any_two_jointly",
  "authorized_signatory",
];
export const MAX_JOINT_HOLDERS = 4;
export const ALLOWED_TURNOVER_BANDS = [
  "",
  "below_1l",
  "1l_to_5l",
  "5l_to_25l",
  "above_25l",
];
export const ACCOUNT_STATUSES = [
  "pending",
  "active",
  "inactive",
  "dormant",
  "rejected",
  "frozen",
  "closed",
];
export const FREEZE_TYPES = ["debit_freeze", "credit_freeze", "total_freeze"];

export const ACCOUNT_POPULATE = [
  {
    path: "customer",
    select:
      "customerCode fullName phone email communicationPreference address homeBranch kycStatus customerType riskCategory pepFlag taxIdType",
    populate: { path: "homeBranch", select: "branchCode branchName ifscCode" },
  },
  {
    path: "jointHolders.customer",
    select: "customerCode fullName phone kycStatus customerType",
  },
  { path: "branch", select: "branchCode branchName ifscCode" },
  {
    path: "savingsProduct",
    select:
      "productCode productName accountType schemeCategory minimumBalancePaise interestRate dailyWithdrawalLimitPaise dailyTransferLimitPaise portalEligible allowJoint allowMinor",
  },
  {
    path: "initialDeposit.deposit",
    select: "depositReference status amount receiptNumber initiatedBy",
  },
  { path: "eddVerifiedBy", select: "name employeeId role" },
  { path: "createdBy", select: "name employeeId role" },
  { path: "approvedBy", select: "name employeeId role" },
  { path: "rejectedBy", select: "name employeeId role" },
  { path: "frozenBy", select: "name employeeId role" },
  { path: "closedBy", select: "name employeeId role" },
  { path: "lienUpdatedBy", select: "name employeeId role" },
  { path: "nomineeUpdatedBy", select: "name employeeId role" },
  { path: "updatedBy", select: "name employeeId role" },
  { path: "statusHistory.changedBy", select: "name employeeId role" },
];

export const ACCOUNT_LIFECYCLE_CUSTOMER_POPULATE = {
  path: "customer",
  select:
    "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag",
};

export const ACCOUNT_LIFECYCLE_JOINT_POPULATE = {
  path: "jointHolders.customer",
  select: "fullName status approvalStatus membershipStatus kycStatus kycDocuments",
};

export const buildAccountBranchScopeFilter = async (user) => {
  if (hasRolePermission(user?.role, PERMISSIONS.ACCOUNT_VIEW_ALL_BRANCHES)) {
    return {};
  }
  const userBranch = await resolveUserBranch(user);
  if (!userBranch) {
    return {};
  }

  const branchCustomerIds = await Customer.find({
    homeBranch: userBranch._id,
  }).distinct("_id");

  return {
    $or: [
      { branch: userBranch._id },
      { branch: null, customer: { $in: branchCustomerIds } },
    ],
  };
};

export const assertAccountBranchAccess = async (user, account) => {
  if (hasRolePermission(user?.role, PERMISSIONS.ACCOUNT_VIEW_ALL_BRANCHES)) {
    return;
  }
  const userBranch = await resolveUserBranch(user);
  if (!userBranch) return;

  const accBranchId =
    account?.branch?._id ||
    account?.branch ||
    account?.customer?.homeBranch?._id ||
    account?.customer?.homeBranch;

  if (accBranchId && String(accBranchId) !== String(userBranch._id)) {
    throw new LedgerError(
      "Access denied: account belongs to a different branch.",
      403
    );
  }
};

export const formatAccountForUser = (account, user) => {
  if (!account) return account;
  if (hasRolePermission(user?.role, PERMISSIONS.CUSTOMER_UNMASK_PII)) {
    return account;
  }

  const formatted = { ...account };

  if (formatted.customer && typeof formatted.customer === "object") {
    const maskedCustomer = { ...formatted.customer };
    if (maskedCustomer.phone) {
      maskedCustomer.phone = maskPhone(maskedCustomer.phone);
    }
    if (maskedCustomer.email) {
      maskedCustomer.email = maskEmail(maskedCustomer.email);
    }
    if ("address" in maskedCustomer) {
      delete maskedCustomer.address;
    }
    formatted.customer = maskedCustomer;
  }

  if (Array.isArray(formatted.jointHolders)) {
    formatted.jointHolders = formatted.jointHolders.map((holder) => {
      if (!holder?.customer || typeof holder.customer !== "object") {
        return holder;
      }
      return {
        ...holder,
        customer: {
          ...holder.customer,
          ...(holder.customer.phone
            ? { phone: maskPhone(holder.customer.phone) }
            : {}),
        },
      };
    });
  }

  return formatted;
};

export const mapAccountWithBreakdown = (account, breakdown, includeBranchFallback = false) => ({
  ...account,
  ...(includeBranchFallback
    ? { branch: account.branch || account.customer?.homeBranch || null }
    : {}),
  balancePaise: breakdown.ledgerBalancePaise,
  balance: paiseToRupees(breakdown.ledgerBalancePaise),
  pendingHoldPaise: breakdown.pendingHoldPaise,
  pendingHold: paiseToRupees(breakdown.pendingHoldPaise),
  unclearedChequePaise: breakdown.unclearedChequePaise,
  unclearedCheque: paiseToRupees(breakdown.unclearedChequePaise),
  lienAmountPaise: breakdown.lienAmountPaise,
  lienAmount: paiseToRupees(breakdown.lienAmountPaise),
  minimumBalancePaise: breakdown.minimumBalancePaise,
  minimumBalance: paiseToRupees(breakdown.minimumBalancePaise),
  availableBalancePaise: breakdown.availableBalancePaise,
  availableBalance: paiseToRupees(breakdown.availableBalancePaise),
  withdrawableBalancePaise: breakdown.withdrawableBalancePaise,
  withdrawableBalance: paiseToRupees(breakdown.withdrawableBalancePaise),
});

export const isMakerCheckerRequired = async () => {
  const limits = await getEffectiveSystemLimits();
  return limits.makerCheckerMandatory;
};

export const getAgeYears = (dob) => {
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
    age -= 1;
  }
  return age;
};

export const isPhotoKycDoc = (d) =>
  (d.docCategory === "photo" || d.docType === "photo") &&
  d.reviewStatus !== "rejected";

export const isSignatureKycDoc = (d) =>
  (d.docCategory === "signature" || d.docType === "signature") &&
  d.reviewStatus !== "rejected";

export const assertHolderKycDocuments = (customerDoc, label = "Customer") => {
  const docs = Array.isArray(customerDoc?.kycDocuments)
    ? customerDoc.kycDocuments
    : [];
  const hasPhoto = docs.some(isPhotoKycDoc);
  const hasSignature = docs.some(isSignatureKycDoc);

  if (!hasPhoto || !hasSignature) {
    const missing = [
      ...(!hasPhoto ? ["Photograph"] : []),
      ...(!hasSignature ? ["Specimen Signature"] : []),
    ].join(" and ");
    throw new LedgerError(
      `${label} must have an uploaded ${missing} on file (Customer Details -> KYC Documents) before opening or activating an account.`,
      400
    );
  }
};

export const parseAndValidateNominee = ({
  nominee,
  nomineeOptOut = false,
  requireExplicitChoice = false,
}) => {
  const optOut = Boolean(nomineeOptOut);
  if (optOut) {
    return {
      nomineeOptOut: true,
      nominee: {
        name: "",
        relationship: "",
        dateOfBirth: null,
        mobile: undefined,
        address: "",
        guardianName: "",
        guardianRelationship: "",
      },
    };
  }

  const raw = nominee && typeof nominee === "object" ? nominee : {};
  const name = raw.name?.trim() || "";

  if (!name) {
    if (requireExplicitChoice) {
      throw new LedgerError(
        "Please provide nominee details or explicitly confirm nominee opt-out.",
        400
      );
    }
    return {
      nomineeOptOut: false,
      nominee: undefined,
    };
  }

  const relationship = raw.relationship?.trim() || "";
  if (!relationship) {
    throw new LedgerError("Nominee relationship is required.", 400);
  }

  let nomineeDob = null;
  if (raw.dateOfBirth) {
    nomineeDob = new Date(raw.dateOfBirth);
    if (Number.isNaN(nomineeDob.getTime()) || nomineeDob >= new Date()) {
      throw new LedgerError("Please provide a valid nominee date of birth.", 400);
    }
  }

  const guardianName = raw.guardianName?.trim() || "";
  const guardianRelationship = raw.guardianRelationship?.trim() || "";

  if (nomineeDob && getAgeYears(nomineeDob) < 18 && !guardianName) {
    throw new LedgerError(
      "A guardian name is required when the nominee is a minor (under 18 years).",
      400
    );
  }

  return {
    nomineeOptOut: false,
    nominee: {
      name,
      relationship,
      dateOfBirth: nomineeDob,
      mobile: raw.mobile,
      address: raw.address?.trim() || "",
      guardianName,
      guardianRelationship,
    },
  };
};

export const validateCorporateSignatories = ({
  modeOfOperation,
  authorizedSignatories,
}) => {
  const requestedOp = modeOfOperation || "authorized_signatory";
  if (!CORPORATE_MODES_OF_OPERATION.includes(requestedOp)) {
    throw new LedgerError(
      "Corporate accounts require a valid signing mandate (sole_proprietor, any_two_jointly, or authorized_signatory).",
      400
    );
  }

  if (!Array.isArray(authorizedSignatories) || authorizedSignatories.length === 0) {
    throw new LedgerError(
      "Corporate accounts require at least one authorized signatory.",
      400
    );
  }

  const resolvedSignatories = authorizedSignatories.map((sig) => {
    const sigName = String(sig?.name || "").trim();
    if (!sigName) {
      throw new LedgerError(
        "Each authorized signatory must include a full name.",
        400
      );
    }
    return {
      name: sigName.slice(0, 100),
      designation: String(sig?.designation || "").trim().slice(0, 80),
      customer:
        sig?.customer && mongoose.isValidObjectId(sig.customer)
          ? sig.customer
          : null,
      idNumberMasked: String(sig?.idNumberMasked || "").trim().slice(0, 30),
    };
  });

  return { resolvedModeOfOperation: requestedOp, resolvedSignatories };
};

export const validateJointHolders = async ({
  primaryCustomerId,
  modeOfOperation,
  jointHolders,
}) => {
  const requestedOp = modeOfOperation || "either_or_survivor";
  if (!JOINT_MODES_OF_OPERATION.includes(requestedOp)) {
    throw new LedgerError(
      "Joint accounts require a valid mode of operation (either_or_survivor, former_or_survivor, jointly, or anyone_or_survivor).",
      400
    );
  }

  if (!Array.isArray(jointHolders) || jointHolders.length === 0) {
    throw new LedgerError(
      "Joint accounts require at least one verified co-holder.",
      400
    );
  }

  if (jointHolders.length > MAX_JOINT_HOLDERS) {
    throw new LedgerError(
      `A joint account can have at most ${MAX_JOINT_HOLDERS} co-holders.`,
      400
    );
  }

  const seenIds = new Set([String(primaryCustomerId)]);
  const resolvedJointHolders = [];

  for (const item of jointHolders) {
    const coId = typeof item === "string" ? item : item?.customerId || item?.customer;
    if (!coId || !mongoose.isValidObjectId(coId)) {
      throw new LedgerError(
        "Each joint holder must reference a valid customer ID.",
        400
      );
    }
    if (seenIds.has(String(coId))) {
      throw new LedgerError(
        "Duplicate or primary customer cannot be added as a joint co-holder.",
        400
      );
    }
    seenIds.add(String(coId));

    const coCust = await Customer.findById(coId).lean();
    if (
      !coCust ||
      coCust.status !== "active" ||
      coCust.approvalStatus !== "approved" ||
      coCust.membershipStatus !== "active" ||
      coCust.kycStatus !== "verified"
    ) {
      throw new LedgerError(
        "All joint holders must be active paid members with approved onboarding and verified KYC.",
        400
      );
    }

    if (coCust.customerType === "corporate") {
      throw new LedgerError(
        "Corporate entities cannot be added as personal joint co-holders.",
        400
      );
    }

    const coAge = coCust.dateOfBirth ? getAgeYears(new Date(coCust.dateOfBirth)) : null;
    if (coCust.customerType === "minor" || (coAge !== null && coAge < 18)) {
      throw new LedgerError(
        "Minor customers cannot be added as joint co-holders.",
        400
      );
    }

    assertHolderKycDocuments(coCust, `Joint co-holder (${coCust.fullName})`);

    resolvedJointHolders.push({
      customer: coCust._id,
      relationship:
        typeof item === "object" ? String(item.relationship || "").trim() : "",
      addedAt: new Date(),
    });
  }

  return { resolvedModeOfOperation: requestedOp, resolvedJointHolders };
};

export const resolveSavingsProductForAccount = async ({
  savingsProductId,
  accountType,
  accountMode,
  customer,
  customerAge,
  isCorporateCustomer,
  isMinorCustomer,
}) => {
  let savingsProduct = null;
  if (savingsProductId) {
    if (!mongoose.isValidObjectId(savingsProductId)) {
      throw new LedgerError("Invalid product scheme ID.", 400);
    }
    savingsProduct = await SavingsProduct.findOne({
      _id: savingsProductId,
      status: "active",
    }).lean();
    if (!savingsProduct) {
      throw new LedgerError("Active product scheme not found.", 404);
    }
    if ((savingsProduct.accountType || "savings") !== accountType) {
      throw new LedgerError(
        `Selected scheme (${savingsProduct.productName}) is not configured for ${accountType} accounts.`,
        400
      );
    }
  } else {
    const preferredCode =
      accountType === "current"
        ? isCorporateCustomer
          ? "CA-CORP"
          : "CA-BASIC"
        : isMinorCustomer
          ? "SB-MINOR"
          : "SB-REG";
    savingsProduct =
      (await SavingsProduct.findOne({
        productCode: preferredCode,
        accountType,
        status: "active",
      }).lean()) ||
      (await SavingsProduct.findOne({
        accountType,
        isDefault: true,
        status: "active",
      }).lean()) ||
      (await SavingsProduct.findOne({ accountType, status: "active" }).lean());
  }

  if (!savingsProduct) return null;

  if (accountMode === "minor" && !savingsProduct.allowMinor) {
    throw new LedgerError(
      `The ${savingsProduct.productName} scheme does not permit Minor accounts.`,
      400
    );
  }
  if (accountMode === "joint" && !savingsProduct.allowJoint) {
    throw new LedgerError(
      `The ${savingsProduct.productName} scheme does not permit Joint accounts.`,
      400
    );
  }
  if (
    savingsProduct.schemeCategory === "senior_citizen" &&
    (customerAge === null || customerAge < 60)
  ) {
    throw new LedgerError(
      "Customer must be at least 60 years old (verified by Date of Birth) to open a Senior Citizen scheme.",
      400
    );
  }
  if (
    !isCorporateCustomer &&
    customerAge !== null &&
    savingsProduct.minCustomerAge > 0 &&
    customerAge < savingsProduct.minCustomerAge
  ) {
    throw new LedgerError(
      `Primary customer must be at least ${savingsProduct.minCustomerAge} years old for ${savingsProduct.productName}.`,
      400
    );
  }
  if (
    !isCorporateCustomer &&
    customerAge !== null &&
    savingsProduct.maxCustomerAge !== null &&
    customerAge > savingsProduct.maxCustomerAge
  ) {
    throw new LedgerError(
      `Primary customer age cannot exceed ${savingsProduct.maxCustomerAge} years for ${savingsProduct.productName}.`,
      400
    );
  }

  // RBI BSBDA Rule: Max 1 zero-balance basic savings account per individual customer
  if (savingsProduct.schemeCategory === "zero_balance") {
    const zeroBalProductIds = await SavingsProduct.find({
      schemeCategory: "zero_balance",
    }).distinct("_id");
    const existingBsbda = await Account.exists({
      customer: customer._id,
      savingsProduct: { $in: zeroBalProductIds },
      status: { $nin: ["rejected", "closed"] },
    });
    if (existingBsbda) {
      throw new LedgerError(
        "RBI BSBDA rule: customer already holds an active or pending Zero-Balance Basic Savings account.",
        409
      );
    }
  }

  return savingsProduct;
};

export const parseInitialDeposit = (initialDeposit, customerFullName) => {
  if (
    !initialDeposit ||
    typeof initialDeposit !== "object" ||
    initialDeposit.amount === undefined ||
    initialDeposit.amount === null ||
    String(initialDeposit.amount).trim() === "" ||
    Number(initialDeposit.amount) === 0
  ) {
    return null;
  }

  const initMode = initialDeposit.paymentMode || "cash";
  if (!["cash", "cheque", "transfer"].includes(initMode)) {
    throw new LedgerError(
      "Initial deposit mode must be cash, cheque, or transfer.",
      400
    );
  }

  const amountPaise = rupeesToPaise(initialDeposit.amount);
  if (
    initMode === "cheque" &&
    (!initialDeposit.chequeNumber?.trim() || !initialDeposit.bankName?.trim())
  ) {
    throw new LedgerError(
      "Cheque number and bank name are required for an initial cheque deposit.",
      400
    );
  }

  let parsedChequeDate = null;
  if (initialDeposit.chequeDate) {
    parsedChequeDate = new Date(initialDeposit.chequeDate);
    if (Number.isNaN(parsedChequeDate.getTime())) {
      throw new LedgerError("Invalid initial deposit cheque date.", 400);
    }
  }

  return {
    paymentMode: initMode,
    amountPaise,
    amount: paiseToRupees(amountPaise),
    depositorName: String(initialDeposit.depositorName || customerFullName || "")
      .trim()
      .slice(0, 120),
    chequeNumber:
      initMode === "cheque" ? initialDeposit.chequeNumber.trim().slice(0, 30) : "",
    chequeDate: initMode === "cheque" ? parsedChequeDate : null,
    bankName: initMode === "cheque" ? initialDeposit.bankName.trim().slice(0, 120) : "",
    remarks: String(initialDeposit.remarks || "Initial account opening deposit")
      .trim()
      .slice(0, 250),
  };
};

export const resolveAccountServices = ({
  services = {},
  accountMode,
  accountType,
  savingsProduct,
}) => ({
  chequeBook:
    accountMode === "minor"
      ? false
      : Boolean(services?.chequeBook ?? accountType === "current"),
  passbook:
    accountType === "current"
      ? Boolean(services?.passbook ?? false)
      : Boolean(services?.passbook ?? true),
  eStatement: Boolean(services?.eStatement ?? true),
  smsAlerts: Boolean(services?.smsAlerts ?? true),
  emailAlerts: Boolean(services?.emailAlerts ?? true),
  portalAccess:
    accountMode === "minor" || (savingsProduct && !savingsProduct.portalEligible)
      ? false
      : Boolean(services?.portalAccess ?? true),
});

export const handleAccountError = (
  res,
  error,
  { logLabel, fallbackMessage, validationFallback = "Validation failed." }
) => {
  if (error instanceof LedgerError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
    });
  }

  if (error?.name === "ValidationError") {
    const firstMessage = Object.values(error.errors)[0]?.message;
    return res.status(400).json({
      success: false,
      message: firstMessage || validationFallback,
    });
  }

  console.error(logLabel, error);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
};
