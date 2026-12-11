import crypto from "crypto";
import mongoose from "mongoose";
import Account, { buildStructuredAccountNumber } from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import SavingsProduct from "../models/SavingsProduct.js";
import SystemSetting from "../models/SystemSetting.js";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import Withdrawal from "../models/Withdrawal.js";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import { ensureDefaultSavingsProducts } from "./savingsProduct.controller.js";
import {
  getAccountBalanceBreakdownPaise,
  getAccountBalanceBreakdownsBatch,
  getAccountBalancePaise,
  LedgerError,
  postTransactionToLedger,
} from "../services/ledger.service.js";
import { generateDepositReference } from "../utils/generateDepositReference.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { sendAccountLifecycleEmail } from "../utils/emailService.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";
import { maskEmail, maskPhone } from "../utils/piiCrypto.js";

const ACCOUNT_TYPES = [
  "savings",
  "current",
  "fixed_deposit",
  "recurring_deposit",
];

const MANUAL_ACCOUNT_TYPES = ["savings", "current"];
const ACCOUNT_MODES = ["single", "joint", "minor", "corporate"];
const JOINT_MODES_OF_OPERATION = [
  "either_or_survivor",
  "former_or_survivor",
  "jointly",
  "anyone_or_survivor",
];
const CORPORATE_MODES_OF_OPERATION = [
  "sole_proprietor",
  "any_two_jointly",
  "authorized_signatory",
];
const MAX_JOINT_HOLDERS = 4;
const ALLOWED_TURNOVER_BANDS = [
  "",
  "below_1l",
  "1l_to_5l",
  "5l_to_25l",
  "above_25l",
];
const ACCOUNT_STATUSES = [
  "pending",
  "active",
  "inactive",
  "dormant",
  "rejected",
  "frozen",
  "closed",
];
const FREEZE_TYPES = ["debit_freeze", "credit_freeze", "total_freeze"];

const ACCOUNT_POPULATE = [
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

const buildBranchScopeFilter = async (user) => {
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

const assertAccountBranchAccess = async (user, account) => {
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

const formatAccountForUser = (account, user) => {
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

const isMakerCheckerRequired = async () => {
  const settings = await SystemSetting.findOne({ configKey: "DEFAULT" })
    .select("limits.makerCheckerMandatory")
    .lean();
  return settings?.limits?.makerCheckerMandatory ?? true;
};

const getAgeYears = (dob) => {
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDiff = today.getMonth() - dob.getMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && today.getDate() < dob.getDate())
  ) {
    age -= 1;
  }
  return age;
};

const isPhotoKycDoc = (d) =>
  (d.docCategory === "photo" || d.docType === "photo") &&
  d.reviewStatus !== "rejected";

const isSignatureKycDoc = (d) =>
  (d.docCategory === "signature" || d.docType === "signature") &&
  d.reviewStatus !== "rejected";

const assertHolderKycDocuments = (customerDoc, label = "Customer") => {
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

const computeAccountPayloadHash = (payload = {}) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");

const parseAndValidateNominee = ({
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

// CREATE ACCOUNT
export const createAccount = async (req, res) => {
  try {
    const {
      customerId,
      accountType = "savings",
      savingsProductId,
      accountMode = "single",
      modeOfOperation,
      jointHolders = [],
      authorizedSignatories = [],
      nominee,
      nomineeOptOut = false,
      services = {},
      accountPurpose = "",
      expectedMonthlyTurnover = "",
      eddRemarks = "",
      initialDeposit = null,
    } = req.body;

    const payloadHash = computeAccountPayloadHash({
      customerId: String(customerId || ""),
      accountType: String(accountType || ""),
      savingsProductId: String(savingsProductId || ""),
      accountMode: String(accountMode || ""),
      initialAmount: initialDeposit?.amount ? Number(initialDeposit.amount) : 0,
    });

    const rawIdempotencyKey =
      req.get("Idempotency-Key") ?? req.body.idempotencyKey;
    let idempotencyKey;

    if (
      rawIdempotencyKey !== undefined &&
      rawIdempotencyKey !== null &&
      String(rawIdempotencyKey).trim() !== ""
    ) {
      idempotencyKey = String(rawIdempotencyKey).trim();
      if (idempotencyKey.length > 128) {
        return res.status(400).json({
          success: false,
          message: "Idempotency key cannot exceed 128 characters.",
        });
      }

      const existing = await Account.findOne({ idempotencyKey })
        .populate(ACCOUNT_POPULATE)
        .lean();

      if (existing) {
        if (String(existing.createdBy?._id || existing.createdBy) !== String(req.user._id)) {
          return res.status(409).json({
            success: false,
            message: "Idempotency key is already in use.",
          });
        }
        if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
          return res.status(409).json({
            success: false,
            message: "Idempotency key cannot be reused with different account details.",
          });
        }
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Account application already exists.",
          data: formatAccountForUser(existing, req.user),
        });
      }
    }

    if (!customerId || !accountType) {
      return res.status(400).json({
        success: false,
        message: "Customer ID and account type are required.",
      });
    }

    if (!mongoose.isValidObjectId(customerId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid customer ID.",
      });
    }

    if (!ACCOUNT_TYPES.includes(accountType)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account type.",
      });
    }

    if (!MANUAL_ACCOUNT_TYPES.includes(accountType)) {
      return res.status(400).json({
        success: false,
        message:
          "Fixed Deposit and Recurring Deposit accounts must be opened through the Term Deposits module.",
      });
    }

    if (!ACCOUNT_MODES.includes(accountMode)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account mode.",
      });
    }

    if (!ALLOWED_TURNOVER_BANDS.includes(String(expectedMonthlyTurnover || ""))) {
      return res.status(400).json({
        success: false,
        message: "Invalid expected monthly turnover range.",
      });
    }

    const customer = await Customer.findOne({
      _id: customerId,
      status: "active",
    });

    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Active customer not found.",
      });
    }

    if (customer.approvalStatus !== "approved") {
      return res.status(400).json({
        success: false,
        message: "Customer onboarding must be approved before opening an account.",
      });
    }

    if (customer.membershipStatus !== "active") {
      return res.status(400).json({
        success: false,
        message: "Active paid membership (₹200) is required before opening an account.",
      });
    }

    if (customer.kycStatus !== "verified") {
      return res.status(400).json({
        success: false,
        message: "Customer KYC must be verified before opening an account.",
      });
    }

    assertHolderKycDocuments(customer, "Primary customer");

    const userBranch = await resolveUserBranch(req.user);
    if (
      !hasRolePermission(req.user?.role, PERMISSIONS.ACCOUNT_VIEW_ALL_BRANCHES) &&
      userBranch &&
      customer.homeBranch &&
      String(customer.homeBranch) !== String(userBranch._id)
    ) {
      return res.status(403).json({
        success: false,
        message: "You can only open accounts for customers in your assigned branch.",
      });
    }

    const isCorporateCustomer = customer.customerType === "corporate";
    if (isCorporateCustomer && accountType !== "current") {
      return res.status(400).json({
        success: false,
        message: "Corporate / business customers must open a Current Account.",
      });
    }
    if (isCorporateCustomer && accountMode !== "corporate") {
      return res.status(400).json({
        success: false,
        message: "Corporate customers must use Corporate account mode.",
      });
    }
    if (!isCorporateCustomer && accountMode === "corporate") {
      return res.status(400).json({
        success: false,
        message: "Corporate account mode is only permitted for Corporate customers.",
      });
    }

    const customerAge = customer.dateOfBirth
      ? getAgeYears(new Date(customer.dateOfBirth))
      : null;
    const isMinorCustomer =
      customer.customerType === "minor" ||
      (customerAge !== null && customerAge < 18);

    if (isMinorCustomer && accountType !== "savings") {
      return res.status(400).json({
        success: false,
        message: "Minor customers can only open a Savings account.",
      });
    }

    if (isMinorCustomer && accountMode !== "minor") {
      return res.status(400).json({
        success: false,
        message: "Minor customers can only open an account in Minor mode.",
      });
    }

    if (accountMode === "minor") {
      if (!isMinorCustomer) {
        return res.status(400).json({
          success: false,
          message:
            "Minor account mode is only permitted for customers under 18 years of age.",
        });
      }
      if (!customer.guardian?.name?.trim() || !customer.guardian?.relationship?.trim()) {
        return res.status(400).json({
          success: false,
          message:
            "Customer guardian details must be on file before opening a minor account.",
        });
      }
    }

    let parsedNomineeState;
    if (accountMode === "corporate") {
      parsedNomineeState = {
        nomineeOptOut: true,
        nominee: undefined,
      };
    } else {
      parsedNomineeState = parseAndValidateNominee({
        nominee,
        nomineeOptOut,
        requireExplicitChoice: false,
      });
    }

    let resolvedModeOfOperation =
      accountMode === "minor" ? "minor_with_guardian" : "single";
    const resolvedJointHolders = [];
    const resolvedSignatories = [];

    if (accountMode === "corporate") {
      const requestedOp = modeOfOperation || "authorized_signatory";
      if (!CORPORATE_MODES_OF_OPERATION.includes(requestedOp)) {
        return res.status(400).json({
          success: false,
          message:
            "Corporate accounts require a valid signing mandate (sole_proprietor, any_two_jointly, or authorized_signatory).",
        });
      }
      resolvedModeOfOperation = requestedOp;

      if (!Array.isArray(authorizedSignatories) || authorizedSignatories.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Corporate accounts require at least one authorized signatory.",
        });
      }

      for (const sig of authorizedSignatories) {
        const sigName = String(sig?.name || "").trim();
        if (!sigName) {
          return res.status(400).json({
            success: false,
            message: "Each authorized signatory must include a full name.",
          });
        }
        resolvedSignatories.push({
          name: sigName.slice(0, 100),
          designation: String(sig?.designation || "").trim().slice(0, 80),
          customer:
            sig?.customer && mongoose.isValidObjectId(sig.customer)
              ? sig.customer
              : null,
          idNumberMasked: String(sig?.idNumberMasked || "").trim().slice(0, 30),
        });
      }
    }

    if (accountMode === "joint") {
      const requestedOp = modeOfOperation || "either_or_survivor";
      if (!JOINT_MODES_OF_OPERATION.includes(requestedOp)) {
        return res.status(400).json({
          success: false,
          message:
            "Joint accounts require a valid mode of operation (either_or_survivor, former_or_survivor, jointly, or anyone_or_survivor).",
        });
      }
      resolvedModeOfOperation = requestedOp;

      if (!Array.isArray(jointHolders) || jointHolders.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Joint accounts require at least one verified co-holder.",
        });
      }

      if (jointHolders.length > MAX_JOINT_HOLDERS) {
        return res.status(400).json({
          success: false,
          message: `A joint account can have at most ${MAX_JOINT_HOLDERS} co-holders.`,
        });
      }

      const seenIds = new Set([String(customer._id)]);
      for (const item of jointHolders) {
        const coId = typeof item === "string" ? item : item?.customerId || item?.customer;
        if (!coId || !mongoose.isValidObjectId(coId)) {
          return res.status(400).json({
            success: false,
            message: "Each joint holder must reference a valid customer ID.",
          });
        }
        if (seenIds.has(String(coId))) {
          return res.status(400).json({
            success: false,
            message: "Duplicate or primary customer cannot be added as a joint co-holder.",
          });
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
          return res.status(400).json({
            success: false,
            message:
              "All joint holders must be active paid members with approved onboarding and verified KYC.",
          });
        }

        if (coCust.customerType === "corporate") {
          return res.status(400).json({
            success: false,
            message: "Corporate entities cannot be added as personal joint co-holders.",
          });
        }

        const coAge = coCust.dateOfBirth
          ? getAgeYears(new Date(coCust.dateOfBirth))
          : null;
        if (coCust.customerType === "minor" || (coAge !== null && coAge < 18)) {
          return res.status(400).json({
            success: false,
            message: "Minor customers cannot be added as joint co-holders.",
          });
        }

        assertHolderKycDocuments(coCust, `Joint co-holder (${coCust.fullName})`);

        resolvedJointHolders.push({
          customer: coCust._id,
          relationship:
            typeof item === "object" ? String(item.relationship || "").trim() : "",
          addedAt: new Date(),
        });
      }
    }

    await ensureDefaultSavingsProducts(req.user._id);

    let savingsProduct = null;
    if (savingsProductId) {
      if (!mongoose.isValidObjectId(savingsProductId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid product scheme ID.",
        });
      }
      savingsProduct = await SavingsProduct.findOne({
        _id: savingsProductId,
        status: "active",
      }).lean();
      if (!savingsProduct) {
        return res.status(404).json({
          success: false,
          message: "Active product scheme not found.",
        });
      }
      if ((savingsProduct.accountType || "savings") !== accountType) {
        return res.status(400).json({
          success: false,
          message: `Selected scheme (${savingsProduct.productName}) is not configured for ${accountType} accounts.`,
        });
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

    if (savingsProduct) {
      if (accountMode === "minor" && !savingsProduct.allowMinor) {
        return res.status(400).json({
          success: false,
          message: `The ${savingsProduct.productName} scheme does not permit Minor accounts.`,
        });
      }
      if (accountMode === "joint" && !savingsProduct.allowJoint) {
        return res.status(400).json({
          success: false,
          message: `The ${savingsProduct.productName} scheme does not permit Joint accounts.`,
        });
      }
      if (savingsProduct.schemeCategory === "senior_citizen") {
        if (customerAge === null || customerAge < 60) {
          return res.status(400).json({
            success: false,
            message:
              "Customer must be at least 60 years old (verified by Date of Birth) to open a Senior Citizen scheme.",
          });
        }
      }
      if (
        !isCorporateCustomer &&
        customerAge !== null &&
        savingsProduct.minCustomerAge > 0 &&
        customerAge < savingsProduct.minCustomerAge
      ) {
        return res.status(400).json({
          success: false,
          message: `Primary customer must be at least ${savingsProduct.minCustomerAge} years old for ${savingsProduct.productName}.`,
        });
      }
      if (
        !isCorporateCustomer &&
        customerAge !== null &&
        savingsProduct.maxCustomerAge !== null &&
        customerAge > savingsProduct.maxCustomerAge
      ) {
        return res.status(400).json({
          success: false,
          message: `Primary customer age cannot exceed ${savingsProduct.maxCustomerAge} years for ${savingsProduct.productName}.`,
        });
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
          return res.status(409).json({
            success: false,
            message:
              "RBI BSBDA rule: customer already holds an active or pending Zero-Balance Basic Savings account.",
          });
        }
      }
    }

    // PEP / High-Risk Enhanced Due Diligence (EDD) check
    const requiresEdd = Boolean(
      customer.pepFlag || customer.riskCategory === "high"
    );
    const cleanEddRemarks = String(eddRemarks || "").trim();
    if (requiresEdd && cleanEddRemarks.length < 10) {
      return res.status(400).json({
        success: false,
        message:
          "Enhanced Due Diligence (EDD) remarks (minimum 10 characters) are mandatory for High-Risk or PEP customers.",
      });
    }

    // Optional initial deposit validation
    let parsedInitialDeposit = null;
    if (
      initialDeposit &&
      typeof initialDeposit === "object" &&
      initialDeposit.amount !== undefined &&
      initialDeposit.amount !== null &&
      String(initialDeposit.amount).trim() !== "" &&
      Number(initialDeposit.amount) !== 0
    ) {
      const initMode = initialDeposit.paymentMode || "cash";
      if (!["cash", "cheque", "transfer"].includes(initMode)) {
        return res.status(400).json({
          success: false,
          message: "Initial deposit mode must be cash, cheque, or transfer.",
        });
      }
      const amountPaise = rupeesToPaise(initialDeposit.amount);
      if (initMode === "cheque") {
        if (!initialDeposit.chequeNumber?.trim() || !initialDeposit.bankName?.trim()) {
          return res.status(400).json({
            success: false,
            message:
              "Cheque number and bank name are required for an initial cheque deposit.",
          });
        }
      }
      let parsedChequeDate = null;
      if (initialDeposit.chequeDate) {
        parsedChequeDate = new Date(initialDeposit.chequeDate);
        if (Number.isNaN(parsedChequeDate.getTime())) {
          return res.status(400).json({
            success: false,
            message: "Invalid initial deposit cheque date.",
          });
        }
      }
      parsedInitialDeposit = {
        paymentMode: initMode,
        amountPaise,
        amount: paiseToRupees(amountPaise),
        depositorName:
          String(initialDeposit.depositorName || customer.fullName || "").trim().slice(0, 120),
        chequeNumber:
          initMode === "cheque" ? initialDeposit.chequeNumber.trim().slice(0, 30) : "",
        chequeDate: initMode === "cheque" ? parsedChequeDate : null,
        bankName:
          initMode === "cheque" ? initialDeposit.bankName.trim().slice(0, 120) : "",
        remarks:
          String(
            initialDeposit.remarks || "Initial account opening deposit"
          )
            .trim()
            .slice(0, 250),
      };
    }

    const resolvedServices = {
      chequeBook:
        accountMode === "minor"
          ? false
          : Boolean(
              services?.chequeBook ?? (accountType === "current")
            ),
      passbook: accountType === "current" ? Boolean(services?.passbook ?? false) : Boolean(services?.passbook ?? true),
      eStatement: Boolean(services?.eStatement ?? true),
      smsAlerts: Boolean(services?.smsAlerts ?? true),
      emailAlerts: Boolean(services?.emailAlerts ?? true),
      portalAccess:
        accountMode === "minor" || (savingsProduct && !savingsProduct.portalEligible)
          ? false
          : Boolean(services?.portalAccess ?? true),
    };

    const existingPending = await Account.exists({
      customer: customer._id,
      accountType,
      status: "pending",
    });
    if (existingPending) {
      return res.status(409).json({
        success: false,
        message: `This customer already has a pending ${accountType} account application.`,
      });
    }

    const resolvedBranchId = customer.homeBranch || userBranch?._id || null;
    let resolvedBranchCode = userBranch?.branchCode || "";
    if (resolvedBranchId && (!userBranch || String(resolvedBranchId) !== String(userBranch._id))) {
      const branchDoc = await Branch.findById(resolvedBranchId)
        .select("branchCode")
        .lean();
      resolvedBranchCode = branchDoc?.branchCode || "";
    }

    const now = new Date();
    const submitReason = savingsProduct
      ? `Account application submitted (${savingsProduct.productCode})`
      : "Account application submitted";

    const session = await mongoose.startSession();
    let createdAccountId = null;

    try {
      await session.withTransaction(async () => {
        let accountDoc = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const [created] = await Account.create(
              [
                {
                  accountNumber: buildStructuredAccountNumber({
                    branchCode: resolvedBranchCode,
                    accountType,
                  }),
                  customer: customer._id,
                  branch: resolvedBranchId,
                  accountType,
                  savingsProduct: savingsProduct?._id || null,
                  accountMode,
                  modeOfOperation: resolvedModeOfOperation,
                  jointHolders: resolvedJointHolders,
                  authorizedSignatories: resolvedSignatories,
                  services: resolvedServices,
                  accountPurpose: String(accountPurpose || "").trim().slice(0, 200),
                  expectedMonthlyTurnover: String(expectedMonthlyTurnover || ""),
                  eddRemarks: cleanEddRemarks,
                  nomineeOptOut: parsedNomineeState.nomineeOptOut,
                  ...(parsedNomineeState.nominee
                    ? { nominee: parsedNomineeState.nominee }
                    : {}),
                  status: "pending",
                  statusReason: submitReason,
                  ...(idempotencyKey ? { idempotencyKey, idempotencyHash: payloadHash } : {}),
                  statusHistory: [
                    {
                      status: "pending",
                      previousStatus: "",
                      reason: submitReason,
                      changedBy: req.user._id,
                      changedAt: now,
                    },
                  ],
                  createdBy: req.user._id,
                },
              ],
              { session }
            );
            accountDoc = created;
            break;
          } catch (createErr) {
            if (
              createErr?.code === 11000 &&
              createErr?.keyPattern?.accountNumber &&
              attempt < 2
            ) {
              continue;
            }
            throw createErr;
          }
        }

        if (parsedInitialDeposit && accountDoc) {
          const modeToDepositType = {
            cash: "cash_deposit",
            cheque: "cheque_deposit",
            transfer: "transfer_deposit",
          };
          const [dep] = await Deposit.create(
            [
              {
                depositReference: generateDepositReference(),
                account: accountDoc._id,
                customer: customer._id,
                depositType: modeToDepositType[parsedInitialDeposit.paymentMode],
                paymentMode: parsedInitialDeposit.paymentMode,
                amount: parsedInitialDeposit.amount,
                amountPaise: parsedInitialDeposit.amountPaise,
                depositorName: parsedInitialDeposit.depositorName,
                chequeNumber: parsedInitialDeposit.chequeNumber,
                chequeDate: parsedInitialDeposit.chequeDate,
                bankName: parsedInitialDeposit.bankName,
                remarks: parsedInitialDeposit.remarks,
                status: "pending",
                initiatedBy: req.user._id,
              },
            ],
            { session }
          );

          accountDoc.initialDeposit = {
            deposit: dep._id,
            depositReference: dep.depositReference,
            amountPaise: dep.amountPaise,
            paymentMode: dep.paymentMode,
          };
          await accountDoc.save({ session });
        }

        createdAccountId = accountDoc._id;
      });
    } finally {
      await session.endSession();
    }

    const populatedAccount = await Account.findById(createdAccountId)
      .populate(ACCOUNT_POPULATE)
      .lean();

    return res.status(201).json({
      success: true,
      message: parsedInitialDeposit
        ? "Account application and initial funding deposit created successfully."
        : "Account application created successfully.",
      data: formatAccountForUser(populatedAccount, req.user),
    });
  } catch (error) {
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
        message: firstMessage || "Validation failed.",
      });
    }

    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey) {
      return res.status(409).json({
        success: false,
        message: "Duplicate account submission detected. Please refresh and check.",
      });
    }

    if (error?.code === 11000 && error?.keyPattern?.customer) {
      return res.status(409).json({
        success: false,
        message: "This customer already has a pending application for this account type.",
      });
    }

    console.error("Create account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create account.",
    });
  }
};

// GET ALL ACCOUNTS
export const getAccounts = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
    const skip = (page - 1) * limit;

    const branchScope = await buildBranchScopeFilter(req.user);
    const conditions = [];
    if (Object.keys(branchScope).length > 0) {
      conditions.push(branchScope);
    }

    if (req.query.status) {
      if (!ACCOUNT_STATUSES.includes(req.query.status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid account status.",
        });
      }
      conditions.push({ status: req.query.status });
    }

    if (req.query.accountType) {
      if (!ACCOUNT_TYPES.includes(req.query.accountType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid account type.",
        });
      }
      conditions.push({ accountType: req.query.accountType });
    }

    if (req.query.customerId) {
      if (!mongoose.isValidObjectId(req.query.customerId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid customer ID.",
        });
      }
      conditions.push({ customer: req.query.customerId });
    }

    if (req.query.search?.trim()) {
      const search = req.query.search.trim().slice(0, 100);
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const matchingCustomers = await Customer.find({
        $or: [
          { fullName: { $regex: escaped, $options: "i" } },
          { customerCode: { $regex: escaped, $options: "i" } },
        ],
      })
        .limit(200)
        .select("_id")
        .lean();

      conditions.push({
        $or: [
          { accountNumber: { $regex: escaped, $options: "i" } },
          { customer: { $in: matchingCustomers.map((c) => c._id) } },
        ],
      });
    }

    const filter =
      conditions.length === 0
        ? {}
        : conditions.length === 1
          ? conditions[0]
          : { $and: conditions };

    const [accounts, total, statusCountsAgg] = await Promise.all([
      Account.find(filter)
        .populate({
          path: "customer",
          select: "customerCode fullName phone homeBranch taxIdType panMasked kycStatus",
          populate: { path: "homeBranch", select: "branchCode branchName ifscCode" },
        })
        .populate("branch", "branchCode branchName ifscCode")
        .populate(
          "savingsProduct",
          "productCode productName schemeCategory minimumBalancePaise interestRate dailyWithdrawalLimitPaise dailyTransferLimitPaise portalEligible"
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Account.countDocuments(filter),
      Account.aggregate([
        { $match: branchScope },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const breakdownsMap = await getAccountBalanceBreakdownsBatch(accounts);

    const accountsWithBalances = accounts.map((account) => {
      const b = breakdownsMap.get(account._id.toString()) || {
        ledgerBalancePaise: 0,
        pendingHoldPaise: 0,
        unclearedChequePaise: 0,
        lienAmountPaise: account.lienAmountPaise || 0,
        minimumBalancePaise: 0,
        availableBalancePaise: 0,
        withdrawableBalancePaise: 0,
      };
      return formatAccountForUser(
        {
          ...account,
          branch: account.branch || account.customer?.homeBranch || null,
          balancePaise: b.ledgerBalancePaise,
          balance: paiseToRupees(b.ledgerBalancePaise),
          pendingHoldPaise: b.pendingHoldPaise,
          pendingHold: paiseToRupees(b.pendingHoldPaise),
          unclearedChequePaise: b.unclearedChequePaise,
          unclearedCheque: paiseToRupees(b.unclearedChequePaise),
          lienAmountPaise: b.lienAmountPaise,
          lienAmount: paiseToRupees(b.lienAmountPaise),
          minimumBalancePaise: b.minimumBalancePaise,
          minimumBalance: paiseToRupees(b.minimumBalancePaise),
          availableBalancePaise: b.availableBalancePaise,
          availableBalance: paiseToRupees(b.availableBalancePaise),
          withdrawableBalancePaise: b.withdrawableBalancePaise,
          withdrawableBalance: paiseToRupees(b.withdrawableBalancePaise),
        },
        req.user
      );
    });

    const summary = {
      total: 0,
      pending: 0,
      active: 0,
      inactive: 0,
      dormant: 0,
      frozen: 0,
      closed: 0,
      rejected: 0,
    };
    for (const row of statusCountsAgg) {
      if (row._id && row._id in summary) {
        summary[row._id] = row.count;
      }
      summary.total += row.count;
    }

    return res.status(200).json({
      success: true,
      data: accountsWithBalances,
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get accounts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load accounts.",
    });
  }
};

// GET ACCOUNT BY ID
export const getAccountById = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(ACCOUNT_POPULATE)
      .lean();

    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    const b = await getAccountBalanceBreakdownPaise(account);

    return res.status(200).json({
      success: true,
      data: formatAccountForUser(
        {
          ...account,
          branch: account.branch || account.customer?.homeBranch || null,
          balancePaise: b.ledgerBalancePaise,
          balance: paiseToRupees(b.ledgerBalancePaise),
          pendingHoldPaise: b.pendingHoldPaise,
          pendingHold: paiseToRupees(b.pendingHoldPaise),
          unclearedChequePaise: b.unclearedChequePaise,
          unclearedCheque: paiseToRupees(b.unclearedChequePaise),
          lienAmountPaise: b.lienAmountPaise,
          lienAmount: paiseToRupees(b.lienAmountPaise),
          minimumBalancePaise: b.minimumBalancePaise,
          minimumBalance: paiseToRupees(b.minimumBalancePaise),
          availableBalancePaise: b.availableBalancePaise,
          availableBalance: paiseToRupees(b.availableBalancePaise),
          withdrawableBalancePaise: b.withdrawableBalancePaise,
          withdrawableBalance: paiseToRupees(b.withdrawableBalancePaise),
        },
        req.user
      ),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get account by ID error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load account.",
    });
  }
};

// GET ACCOUNT BALANCE
export const getAccountBalance = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch fullName customerCode panMasked taxIdType kycStatus kycDocuments"
      )
      .populate("branch", "branchCode branchName ifscCode")
      .populate(
        "savingsProduct",
        "productCode productName schemeCategory dailyWithdrawalLimitPaise dailyTransferLimitPaise minimumBalancePaise"
      )
      .lean();

    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const [b, todayWdAgg, todayTrfAgg, sysSettings] = await Promise.all([
      getAccountBalanceBreakdownPaise(account),
      Withdrawal.aggregate([
        {
          $match: {
            account: account._id,
            status: { $in: ["pending", "approved"] },
            createdAt: { $gte: startOfDay },
          },
        },
        { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
      ]),
      Transfer.aggregate([
        {
          $match: {
            fromAccount: account._id,
            status: { $in: ["pending", "approved"] },
            createdAt: { $gte: startOfDay },
          },
        },
        { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
      ]),
      SystemSetting.findOne({ configKey: "DEFAULT" })
        .select(
          "limits.dailyWithdrawalLimitPaise limits.maxSingleWithdrawalPaise limits.dailyTransferLimitPaise limits.maxSingleTransferPaise"
        )
        .lean(),
    ]);

    const usedWithdrawalTodayPaise = todayWdAgg[0]?.totalPaise || 0;
    const schemeDailyLimit = account.savingsProduct?.dailyWithdrawalLimitPaise;
    const dailyWithdrawalLimitPaise = Number.isInteger(schemeDailyLimit)
      ? schemeDailyLimit
      : Number.isSafeInteger(sysSettings?.limits?.dailyWithdrawalLimitPaise)
        ? sysSettings.limits.dailyWithdrawalLimitPaise
        : 20000000;
    const remainingDailyWithdrawalPaise = Math.max(
      0,
      dailyWithdrawalLimitPaise - usedWithdrawalTodayPaise
    );

    const usedTransferTodayPaise = todayTrfAgg[0]?.totalPaise || 0;
    const schemeTransferDailyLimit = account.savingsProduct?.dailyTransferLimitPaise;
    const dailyTransferLimitPaise = Number.isInteger(schemeTransferDailyLimit)
      ? schemeTransferDailyLimit
      : Number.isSafeInteger(sysSettings?.limits?.dailyTransferLimitPaise)
        ? sysSettings.limits.dailyTransferLimitPaise
        : 50000000;
    const remainingDailyTransferPaise = Math.max(
      0,
      dailyTransferLimitPaise - usedTransferTodayPaise
    );

    const kycDocs = Array.isArray(account.customer?.kycDocuments)
      ? account.customer.kycDocuments
      : [];
    const photoDoc = kycDocs.find(isPhotoKycDoc);
    const signatureDoc = kycDocs.find(isSignatureKycDoc);

    return res.status(200).json({
      success: true,
      data: {
        accountId: account._id,
        accountNumber: account.accountNumber,
        accountType: account.accountType,
        currency: account.currency,
        status: account.status,
        freezeType: account.freezeType || "",
        branch: account.branch || account.customer?.homeBranch || null,
        savingsProduct: account.savingsProduct || null,
        customer: account.customer
          ? {
              _id: account.customer._id,
              fullName: account.customer.fullName,
              customerCode: account.customer.customerCode,
              panMasked: account.customer.panMasked || "",
              taxIdType: account.customer.taxIdType || "pan",
              kycStatus: account.customer.kycStatus,
              hasPhotoOnFile: Boolean(photoDoc),
              photoFileName: photoDoc?.fileName || "",
              photoReviewStatus: photoDoc?.reviewStatus || "",
              hasSignatureOnFile: Boolean(signatureDoc),
              signatureFileName: signatureDoc?.fileName || "",
              signatureReviewStatus: signatureDoc?.reviewStatus || "",
            }
          : null,
        balancePaise: b.ledgerBalancePaise,
        balance: paiseToRupees(b.ledgerBalancePaise),
        pendingHoldPaise: b.pendingHoldPaise,
        pendingHold: paiseToRupees(b.pendingHoldPaise),
        unclearedChequePaise: b.unclearedChequePaise,
        unclearedCheque: paiseToRupees(b.unclearedChequePaise),
        lienAmountPaise: b.lienAmountPaise,
        lienAmount: paiseToRupees(b.lienAmountPaise),
        minimumBalancePaise: b.minimumBalancePaise,
        minimumBalance: paiseToRupees(b.minimumBalancePaise),
        availableBalancePaise: b.availableBalancePaise,
        availableBalance: paiseToRupees(b.availableBalancePaise),
        withdrawableBalancePaise: b.withdrawableBalancePaise,
        withdrawableBalance: paiseToRupees(b.withdrawableBalancePaise),
        usedWithdrawalToday: paiseToRupees(usedWithdrawalTodayPaise),
        dailyWithdrawalLimit: paiseToRupees(dailyWithdrawalLimitPaise),
        remainingDailyWithdrawal: paiseToRupees(remainingDailyWithdrawalPaise),
        maxSingleWithdrawal: paiseToRupees(
          sysSettings?.limits?.maxSingleWithdrawalPaise ?? 50000000
        ),
        usedTransferToday: paiseToRupees(usedTransferTodayPaise),
        dailyTransferLimit: paiseToRupees(dailyTransferLimitPaise),
        remainingDailyTransfer: paiseToRupees(remainingDailyTransferPaise),
        maxSingleTransfer: paiseToRupees(
          sysSettings?.limits?.maxSingleTransferPaise ?? 100000000
        ),
      },
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get account balance error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load account balance.",
    });
  }
};

const applyPendingDecision = async ({ account, decision, reason, req }) => {
  const makerChecker = await isMakerCheckerRequired();
  if (
    makerChecker &&
    req.user?.role !== "super_admin" &&
    String(account.createdBy) === String(req.user._id)
  ) {
    throw new LedgerError(
      "Maker-checker violation: you cannot approve or reject an account you created.",
      403
    );
  }

  const now = new Date();
  const previousStatus = account.status;

  if (decision === "active") {
    if (
      !account.customer ||
      account.customer.status !== "active" ||
      account.customer.approvalStatus !== "approved" ||
      account.customer.membershipStatus !== "active" ||
      account.customer.kycStatus !== "verified"
    ) {
      throw new LedgerError(
        "Customer must remain an active paid member, approved, and KYC-verified to activate this account.",
        400
      );
    }

    assertHolderKycDocuments(account.customer, "Primary customer");

    if (account.accountMode === "joint" && Array.isArray(account.jointHolders)) {
      for (const holder of account.jointHolders) {
        const co = holder.customer;
        if (
          !co ||
          co.status !== "active" ||
          co.approvalStatus !== "approved" ||
          co.membershipStatus !== "active" ||
          co.kycStatus !== "verified"
        ) {
          throw new LedgerError(
            "All joint co-holders must remain active paid members, approved, and KYC-verified to activate this account.",
            400
          );
        }
        assertHolderKycDocuments(co, `Joint co-holder (${co.fullName || "Co-Holder"})`);
      }
    }

    if (account.customer.pepFlag || account.customer.riskCategory === "high") {
      const eddNote = String(account.eddRemarks || "").trim();
      if (eddNote.length < 10) {
        throw new LedgerError(
          "Enhanced Due Diligence (EDD) remarks are required before activating a High-Risk or PEP account.",
          400
        );
      }
      account.eddVerifiedBy = req.user._id;
      account.eddVerifiedAt = now;
    }

    const cleanReason = (reason || "Account approved and activated").trim();
    account.status = "active";
    account.openedAt = account.openedAt || now;
    account.approvedBy = req.user._id;
    account.approvedAt = now;
    account.statusReason = cleanReason;
    account.updatedBy = req.user._id;
    account.statusHistory.push({
      status: "active",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: req.user._id,
      changedAt: now,
    });
  } else {
    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      throw new LedgerError(
        "A rejection reason (minimum 5 characters) is required.",
        400
      );
    }
    account.status = "rejected";
    account.rejectedBy = req.user._id;
    account.rejectedAt = now;
    account.rejectionReason = cleanReason;
    account.statusReason = cleanReason;
    account.updatedBy = req.user._id;
    account.statusHistory.push({
      status: "rejected",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: req.user._id,
      changedAt: now,
    });
  }

  await account.save();

  if (decision === "rejected" && account.initialDeposit?.deposit) {
    const depId =
      account.initialDeposit.deposit?._id || account.initialDeposit.deposit;
    await Deposit.findOneAndUpdate(
      { _id: depId, status: { $in: ["pending", "verified"] } },
      {
        $set: {
          status: "rejected",
          rejectedBy: req.user._id,
          rejectedAt: now,
          rejectionReason: `Account application rejected: ${account.rejectionReason}`.slice(
            0,
            500
          ),
        },
      }
    );
  }

  return account;
};

// APPROVE PENDING ACCOUNT APPLICATION
export const approveAccount = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (account.status !== "pending") {
      return res.status(409).json({
        success: false,
        message: "Only pending account applications can be approved.",
      });
    }

    await applyPendingDecision({
      account,
      decision: "active",
      reason: req.body?.reason,
      req,
    });

    const populated = await Account.findById(account._id)
      .populate(ACCOUNT_POPULATE)
      .lean();

    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: "approved",
      reason: req.body?.reason || populated?.statusReason,
    });

    return res.status(200).json({
      success: true,
      message: "Account approved and activated successfully.",
      notification,
      data: formatAccountForUser(populated, req.user),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Approve account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to approve account.",
    });
  }
};

// REJECT PENDING ACCOUNT APPLICATION
export const rejectAccount = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (account.status !== "pending") {
      return res.status(409).json({
        success: false,
        message: "Only pending account applications can be rejected.",
      });
    }

    await applyPendingDecision({
      account,
      decision: "rejected",
      reason: req.body?.reason,
      req,
    });

    const populated = await Account.findById(account._id)
      .populate(ACCOUNT_POPULATE)
      .lean();

    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: "rejected",
      reason: req.body?.reason || populated?.rejectionReason,
    });

    return res.status(200).json({
      success: true,
      message: "Account application rejected.",
      notification,
      data: formatAccountForUser(populated, req.user),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject account.",
    });
  }
};

// UPDATE ACCOUNT STATUS (FREEZE / UNFREEZE / CLOSE — OR PENDING APPROVAL)
export const updateAccountStatus = async (req, res) => {
  try {
    const { status, reason = "", freezeType = "total_freeze" } = req.body;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    if (!status || !ACCOUNT_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account status.",
      });
    }

    const allowedTransitions = {
      pending: ["active", "rejected"],
      active: ["frozen", "closed"],
      inactive: ["frozen", "closed"],
      dormant: ["frozen", "closed"],
      frozen: ["active", "closed"],
      rejected: [],
      closed: [],
    };

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );

    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
      return res.status(400).json({
        success: false,
        message:
          "Term deposit accounts must be managed through the Term Deposits module.",
      });
    }

    if (!allowedTransitions[account.status]?.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change account status from ${account.status} to ${status}.`,
      });
    }

    if (account.status === "pending") {
      if (!hasRolePermission(req.user?.role, PERMISSIONS.ACCOUNT_APPROVE)) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to approve or reject accounts.",
        });
      }
      await applyPendingDecision({ account, decision: status, reason, req });
      const populated = await Account.findById(account._id)
        .populate(ACCOUNT_POPULATE)
        .lean();
      const notification = await sendAccountLifecycleEmail({
        customer: populated?.customer,
        account: populated,
        event: status === "active" ? "approved" : "rejected",
        reason: reason || populated?.statusReason,
      });
      return res.status(200).json({
        success: true,
        message:
          status === "active"
            ? "Account approved and activated successfully."
            : "Account application rejected.",
        notification,
        data: formatAccountForUser(populated, req.user),
      });
    }

    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A valid reason (minimum 5 characters) is required for this status change.",
      });
    }

    const now = new Date();
    const previousStatus = account.status;

    if (status === "frozen") {
      if (!FREEZE_TYPES.includes(freezeType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid freeze type. Use debit_freeze, credit_freeze, or total_freeze.",
        });
      }

      account.status = "frozen";
      account.freezeType = freezeType;
      account.frozenBy = req.user._id;
      account.frozenAt = now;
      account.statusReason = cleanReason;
      account.updatedBy = req.user._id;
      account.statusHistory.push({
        status: "frozen",
        previousStatus,
        freezeType,
        reason: cleanReason,
        changedBy: req.user._id,
        changedAt: now,
      });
      await account.save();
    } else if (status === "active") {
      account.status = "active";
      account.freezeType = "";
      account.statusReason = cleanReason;
      account.updatedBy = req.user._id;
      account.statusHistory.push({
        status: "active",
        previousStatus,
        freezeType: "",
        reason: cleanReason,
        changedBy: req.user._id,
        changedAt: now,
      });
      await account.save();
    } else if (status === "closed") {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const lockedAccount = await Account.findById(account._id).session(session);
          if (
            !lockedAccount ||
            !["active", "inactive", "dormant", "frozen"].includes(lockedAccount.status)
          ) {
            throw new LedgerError("Account is not in a closable state.", 409);
          }

          if ((lockedAccount.lienAmountPaise || 0) > 0) {
            throw new LedgerError(
              "Cannot close account while an active lien/hold is placed on it.",
              400
            );
          }

          const balancePaise = await getAccountBalancePaise(
            lockedAccount._id,
            session
          );
          if (balancePaise !== 0) {
            throw new LedgerError(
              `Cannot close account with non-zero balance (₹${paiseToRupees(balancePaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })}). Please settle remaining funds first.`,
              400
            );
          }

          const [
            pendingDeposit,
            pendingWithdrawal,
            pendingTransfer,
            pendingTransaction,
            activeLoan,
          ] = await Promise.all([
            Deposit.exists({ account: lockedAccount._id, status: "pending" }).session(session),
            Withdrawal.exists({ account: lockedAccount._id, status: "pending" }).session(session),
            Transfer.exists({
              $or: [{ fromAccount: lockedAccount._id }, { toAccount: lockedAccount._id }],
              status: "pending",
            }).session(session),
            Transaction.exists({
              $or: [{ fromAccount: lockedAccount._id }, { toAccount: lockedAccount._id }],
              status: "pending",
            }).session(session),
            Loan.exists({
              disbursementAccount: lockedAccount._id,
              status: { $in: ["applied", "approved", "disbursed"] },
            }).session(session),
          ]);

          if (pendingDeposit || pendingWithdrawal || pendingTransfer || pendingTransaction) {
            throw new LedgerError(
              "Cannot close account while pending deposits, withdrawals, or transfers exist.",
              409
            );
          }

          if (activeLoan) {
            throw new LedgerError(
              "Cannot close account linked to an active or pending loan.",
              409
            );
          }

          const prevLockedStatus = lockedAccount.status;
          lockedAccount.status = "closed";
          lockedAccount.freezeType = "";
          lockedAccount.closedBy = req.user._id;
          lockedAccount.closedAt = now;
          lockedAccount.statusReason = cleanReason;
          lockedAccount.updatedBy = req.user._id;
          lockedAccount.statusHistory.push({
            status: "closed",
            previousStatus: prevLockedStatus,
            freezeType: "",
            reason: cleanReason,
            changedBy: req.user._id,
            changedAt: now,
          });
          await lockedAccount.save({ session });
        });
      } finally {
        await session.endSession();
      }
    }

    const populated = await Account.findById(account._id)
      .populate(ACCOUNT_POPULATE)
      .lean();

    const lifecycleEvent =
      status === "frozen"
        ? "frozen"
        : status === "closed"
          ? "closed"
          : previousStatus === "frozen" && status === "active"
            ? "unfrozen"
            : null;

    const notification = lifecycleEvent
      ? await sendAccountLifecycleEmail({
          customer: populated?.customer,
          account: populated,
          event: lifecycleEvent,
          reason: cleanReason,
          freezeType: status === "frozen" ? freezeType : "",
        })
      : null;

    return res.status(200).json({
      success: true,
      message: "Account status updated successfully.",
      ...(notification ? { notification } : {}),
      data: formatAccountForUser(populated, req.user),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Update account status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update account status.",
    });
  }
};

// PLACE OR RELEASE LIEN / EARMARK HOLD ON ACCOUNT
export const updateAccountLien = async (req, res) => {
  try {
    const { lienAmount, lienAmountPaise: rawLienPaise, reason = "" } = req.body;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A valid reason (minimum 5 characters) is required for lien changes.",
      });
    }

    let nextLienPaise;
    if (rawLienPaise !== undefined && rawLienPaise !== null && rawLienPaise !== "") {
      const parsed = Number(rawLienPaise);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return res.status(400).json({
          success: false,
          message: "Lien amount in paise must be a non-negative integer.",
        });
      }
      nextLienPaise = parsed;
    } else if (lienAmount !== undefined && lienAmount !== null && lienAmount !== "") {
      const num = Number(lienAmount);
      if (!Number.isFinite(num) || num < 0) {
        return res.status(400).json({
          success: false,
          message: "Lien amount must be zero or positive.",
        });
      }
      nextLienPaise = num === 0 ? 0 : rupeesToPaise(num);
    } else {
      return res.status(400).json({
        success: false,
        message: "Lien amount is required (pass 0 to release an existing lien).",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
      return res.status(400).json({
        success: false,
        message: "Liens can only be managed on transactional savings accounts here.",
      });
    }

    if (!["active", "inactive", "dormant", "frozen"].includes(account.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot manage lien on a ${account.status} account.`,
      });
    }

    const now = new Date();
    account.lienAmountPaise = nextLienPaise;
    account.lienReason = nextLienPaise > 0 ? cleanReason : "";
    account.lienUpdatedBy = req.user._id;
    account.lienUpdatedAt = now;
    account.updatedBy = req.user._id;
    account.statusHistory.push({
      status: account.status,
      previousStatus: account.status,
      freezeType: account.freezeType || "",
      reason: `Lien ${nextLienPaise === 0 ? "released" : `set to ₹${paiseToRupees(nextLienPaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`}: ${cleanReason}`.slice(0, 300),
      changedBy: req.user._id,
      changedAt: now,
    });

    await account.save();

    const [populated, breakdown] = await Promise.all([
      Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
      getAccountBalanceBreakdownPaise(account),
    ]);

    return res.status(200).json({
      success: true,
      message:
        nextLienPaise === 0
          ? "Account lien released successfully."
          : "Account lien updated successfully.",
      data: formatAccountForUser(
        {
          ...populated,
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
        },
        req.user
      ),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Update account lien error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update account lien.",
    });
  }
};

// REACTIVATE INACTIVE OR DORMANT ACCOUNT (REQUIRES VERIFIED KYC)
export const reactivateAccount = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const cleanReason = String(req.body?.reason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A reactivation reason (minimum 5 characters) is required.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (!["inactive", "dormant"].includes(account.status)) {
      return res.status(409).json({
        success: false,
        message: "Only inactive or dormant accounts can be reactivated.",
      });
    }

    if (
      !account.customer ||
      account.customer.status !== "active" ||
      account.customer.kycStatus !== "verified"
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Customer must be active with verified KYC before reactivating an inactive/dormant account.",
      });
    }

    const now = new Date();
    const previousStatus = account.status;
    account.status = "active";
    account.dormantMarkedAt = null;
    account.lastCustomerTransactionAt = now;
    account.statusReason = cleanReason;
    account.updatedBy = req.user._id;
    account.statusHistory.push({
      status: "active",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: req.user._id,
      changedAt: now,
    });

    await account.save();

    const [populated, breakdown] = await Promise.all([
      Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
      getAccountBalanceBreakdownPaise(account),
    ]);

    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: "reactivated",
      reason: cleanReason,
    });

    return res.status(200).json({
      success: true,
      message: "Account reactivated successfully.",
      notification,
      data: formatAccountForUser(
        {
          ...populated,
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
        },
        req.user
      ),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reactivate account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reactivate account.",
    });
  }
};

// SCAN & MARK INACTIVE (12M+) / DORMANT (24M+) ACCOUNTS
export const runDormancyScan = async (req, res) => {
  try {
    const branchScope = await buildBranchScopeFilter(req.user);
    const now = new Date();

    const inactiveCutoff = new Date(now);
    inactiveCutoff.setMonth(inactiveCutoff.getMonth() - 12);

    const dormantCutoff = new Date(now);
    dormantCutoff.setMonth(dormantCutoff.getMonth() - 24);

    const candidates = await Account.find({
      ...branchScope,
      accountType: { $in: ["savings", "current"] },
      status: { $in: ["active", "inactive"] },
    })
      .populate({
        path: "customer",
        select: "fullName customerCode email communicationPreference homeBranch",
        populate: { path: "homeBranch", select: "branchCode branchName ifscCode" },
      })
      .populate("branch", "branchCode branchName ifscCode")
      .populate("savingsProduct", "productName");

    let markedInactive = 0;
    let markedDormant = 0;
    const emailTasks = [];

    for (const acc of candidates) {
      const lastActivity = acc.lastCustomerTransactionAt || acc.openedAt || acc.createdAt;
      if (!lastActivity) continue;

      if (lastActivity <= dormantCutoff) {
        const previousStatus = acc.status;
        acc.status = "dormant";
        acc.dormantMarkedAt = now;
        acc.statusReason = "Marked dormant after 24+ months without customer transactions";
        acc.updatedBy = req.user._id;
        acc.statusHistory.push({
          status: "dormant",
          previousStatus,
          freezeType: "",
          reason: acc.statusReason,
          changedBy: req.user._id,
          changedAt: now,
        });
        await acc.save();
        markedDormant += 1;
        emailTasks.push(
          sendAccountLifecycleEmail({
            customer: acc.customer,
            account: acc,
            event: "dormant",
            reason: acc.statusReason,
          })
        );
      } else if (acc.status === "active" && lastActivity <= inactiveCutoff) {
        acc.status = "inactive";
        acc.statusReason = "Marked inactive after 12+ months without customer transactions";
        acc.updatedBy = req.user._id;
        acc.statusHistory.push({
          status: "inactive",
          previousStatus: "active",
          freezeType: "",
          reason: acc.statusReason,
          changedBy: req.user._id,
          changedAt: now,
        });
        await acc.save();
        markedInactive += 1;
        emailTasks.push(
          sendAccountLifecycleEmail({
            customer: acc.customer,
            account: acc,
            event: "inactive",
            reason: acc.statusReason,
          })
        );
      }
    }

    const emailResults = await Promise.allSettled(emailTasks);
    let emailsSent = 0;
    let emailsSkipped = 0;
    for (const resItem of emailResults) {
      if (resItem.status === "fulfilled" && resItem.value?.delivered) {
        emailsSent += 1;
      } else {
        emailsSkipped += 1;
      }
    }

    return res.status(200).json({
      success: true,
      message: `Dormancy scan complete: ${markedInactive} marked inactive, ${markedDormant} marked dormant (${emailsSent} alert email(s) sent).`,
      data: {
        scanned: candidates.length,
        markedInactive,
        markedDormant,
        emailsSent,
        emailsSkipped,
      },
    });
  } catch (error) {
    console.error("Dormancy scan error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to run dormancy scan.",
    });
  }
};

// SETTLE REMAINING BALANCE (BYPASSING MIN BALANCE) AND CLOSE ACCOUNT ATOMICALLY
export const closeAndSettleAccount = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid account ID.",
    });
  }

  const {
    settlementMode = "cash",
    targetAccountId,
    reason = "",
  } = req.body;

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    return res.status(400).json({
      success: false,
      message: "A valid closure reason (minimum 5 characters) is required.",
    });
  }

  if (!["cash", "transfer"].includes(settlementMode)) {
    return res.status(400).json({
      success: false,
      message: "Settlement mode must be cash or transfer.",
    });
  }

  if (settlementMode === "transfer" && !mongoose.isValidObjectId(targetAccountId)) {
    return res.status(400).json({
      success: false,
      message: "A valid target account ID is required for transfer settlement.",
    });
  }

  const session = await mongoose.startSession();
  try {
    let closedAccountId = null;
    let settledAmountPaise = 0;

    await session.withTransaction(async () => {
      const account = await Account.findById(req.params.id)
        .populate("customer", "homeBranch")
        .session(session);

      if (!account) {
        throw new LedgerError("Account not found.", 404);
      }

      await assertAccountBranchAccess(req.user, account);

      if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
        throw new LedgerError(
          "Term deposit accounts must be settled and closed via the Term Deposits module.",
          400
        );
      }

      if (!["active", "inactive", "dormant", "frozen"].includes(account.status)) {
        throw new LedgerError("Account is not in a closable state.", 409);
      }

      if ((account.lienAmountPaise || 0) > 0) {
        throw new LedgerError(
          "Release the active lien on this account before settling and closing it.",
          400
        );
      }

      const [
        pendingDeposit,
        pendingWithdrawal,
        pendingTransfer,
        pendingTransaction,
        activeLoan,
      ] = await Promise.all([
        Deposit.exists({ account: account._id, status: "pending" }).session(session),
        Withdrawal.exists({ account: account._id, status: "pending" }).session(session),
        Transfer.exists({
          $or: [{ fromAccount: account._id }, { toAccount: account._id }],
          status: "pending",
        }).session(session),
        Transaction.exists({
          $or: [{ fromAccount: account._id }, { toAccount: account._id }],
          status: "pending",
        }).session(session),
        Loan.exists({
          disbursementAccount: account._id,
          status: { $in: ["applied", "approved", "disbursed"] },
        }).session(session),
      ]);

      if (pendingDeposit || pendingWithdrawal || pendingTransfer || pendingTransaction) {
        throw new LedgerError(
          "Cannot close account while pending deposits, withdrawals, or transfers exist.",
          409
        );
      }

      if (activeLoan) {
        throw new LedgerError(
          "Cannot close account linked to an active or pending loan.",
          409
        );
      }

      const balancePaise = await getAccountBalancePaise(account._id, session);
      const now = new Date();

      if (balancePaise > 0) {
        if (!["active", "inactive"].includes(account.status)) {
          throw new LedgerError(
            `Account is ${account.status} with a balance. Unfreeze or reactivate it before settling funds.`,
            400
          );
        }

        if (
          settlementMode === "transfer" &&
          String(targetAccountId) === String(account._id)
        ) {
          throw new LedgerError(
            "Target settlement account cannot be the same as the closing account.",
            400
          );
        }

        const [settlementTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType:
                settlementMode === "transfer" ? "transfer" : "withdrawal",
              fromAccount: account._id,
              toAccount: settlementMode === "transfer" ? targetAccountId : null,
              amount: paiseToRupees(balancePaise),
              amountPaise: balancePaise,
              currency: account.currency || "INR",
              description: `Account closure settlement (${account.accountNumber}): ${cleanReason}`.slice(
                0,
                250
              ),
              status: "approved",
              initiatedBy: req.user._id,
              approvedBy: req.user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await postTransactionToLedger({
          transaction: settlementTx,
          postedBy: req.user._id,
          session,
          skipMinBalance: true,
        });
        settledAmountPaise = balancePaise;
      }

      const previousStatus = account.status;
      account.status = "closed";
      account.freezeType = "";
      account.closedBy = req.user._id;
      account.closedAt = now;
      account.statusReason = cleanReason;
      account.updatedBy = req.user._id;
      account.statusHistory.push({
        status: "closed",
        previousStatus,
        freezeType: "",
        reason: cleanReason,
        changedBy: req.user._id,
        changedAt: now,
      });
      await account.save({ session });
      closedAccountId = account._id;
    });

    const populated = await Account.findById(closedAccountId)
      .populate(ACCOUNT_POPULATE)
      .lean();

    const settlementNote =
      settledAmountPaise > 0
        ? `Final balance of ₹${paiseToRupees(settledAmountPaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })} settled via ${settlementMode}.`
        : "Balance at closure was ₹0.00.";

    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: "closed",
      reason: cleanReason,
      settlementNote,
    });

    return res.status(200).json({
      success: true,
      message: "Account settled and closed successfully.",
      notification,
      data: formatAccountForUser(
        {
          ...populated,
          balancePaise: 0,
          balance: 0,
          pendingHoldPaise: 0,
          pendingHold: 0,
          unclearedChequePaise: 0,
          unclearedCheque: 0,
          lienAmountPaise: 0,
          lienAmount: 0,
          availableBalancePaise: 0,
          availableBalance: 0,
          withdrawableBalancePaise: 0,
          withdrawableBalance: 0,
        },
        req.user
      ),
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Close and settle account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to settle and close account.",
    });
  } finally {
    await session.endSession();
  }
};

// UPDATE NOMINEE DETAILS OR OPT-OUT DECLARATION
export const updateAccountNominee = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const { nominee, nomineeOptOut = false, reason = "" } = req.body;
    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      return res.status(400).json({
        success: false,
        message: "A valid reason (minimum 5 characters) is required for nominee changes.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate(
        "customer",
        "homeBranch status approvalStatus membershipStatus kycStatus kycDocuments riskCategory pepFlag"
      )
      .populate(
        "jointHolders.customer",
        "fullName status approvalStatus membershipStatus kycStatus kycDocuments"
      );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    if (["closed", "rejected"].includes(account.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot update nominee on a ${account.status} account.`,
      });
    }

    if (account.accountMode === "corporate" && !nomineeOptOut) {
      return res.status(400).json({
        success: false,
        message: "Personal nomination (Form DA-1) is not applicable to Corporate accounts.",
      });
    }

    const parsed = parseAndValidateNominee({
      nominee,
      nomineeOptOut,
      requireExplicitChoice: true,
    });

    const now = new Date();
    account.nomineeOptOut = parsed.nomineeOptOut;
    account.nominee = parsed.nominee;
    account.nomineeUpdatedAt = now;
    account.nomineeUpdatedBy = req.user._id;
    account.updatedBy = req.user._id;
    account.statusHistory.push({
      status: account.status,
      previousStatus: account.status,
      freezeType: account.freezeType || "",
      reason: `${parsed.nomineeOptOut ? "Nominee opted out" : `Nominee updated (${parsed.nominee.name})`}: ${cleanReason}`.slice(
        0,
        300
      ),
      changedBy: req.user._id,
      changedAt: now,
    });

    await account.save();

    const [populated, breakdown] = await Promise.all([
      Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
      getAccountBalanceBreakdownPaise(account),
    ]);

    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: "nominee_updated",
      reason: `${parsed.nomineeOptOut ? "Nominee opt-out declared" : `Nominee: ${parsed.nominee.name}`}. ${cleanReason}`,
    });

    return res.status(200).json({
      success: true,
      message: parsed.nomineeOptOut
        ? "Nominee opt-out recorded successfully."
        : "Nominee details updated successfully.",
      notification,
      data: formatAccountForUser(
        {
          ...populated,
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
        },
        req.user
      ),
    });
  } catch (error) {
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
        message: firstMessage || "Nominee validation failed.",
      });
    }
    console.error("Update nominee error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update nominee details.",
    });
  }
};

// STAFF ACCOUNT STATEMENT / PASSBOOK WITH RUNNING BALANCE
export const getAccountStatement = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid account ID.",
      });
    }

    const account = await Account.findById(req.params.id)
      .populate("customer", "customerCode fullName homeBranch")
      .populate("branch", "branchCode branchName ifscCode")
      .lean();

    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found.",
      });
    }

    await assertAccountBranchAccess(req.user, account);

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const skip = (page - 1) * limit;

    const entryFilter = { account: account._id };
    const dateCond = {};
    let parsedToEnd = null;

    if (req.query.fromDate) {
      const from = new Date(req.query.fromDate);
      if (Number.isNaN(from.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid fromDate filter.",
        });
      }
      from.setHours(0, 0, 0, 0);
      dateCond.$gte = from;
    }

    if (req.query.toDate) {
      const to = new Date(req.query.toDate);
      if (Number.isNaN(to.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Invalid toDate filter.",
        });
      }
      to.setHours(23, 59, 59, 999);
      parsedToEnd = to;
      dateCond.$lte = to;
    }

    if (Object.keys(dateCond).length > 0) {
      entryFilter.postedAt = dateCond;
    }

    const windowClosingMatch = {
      account: account._id,
      ...(parsedToEnd ? { postedAt: { $lte: parsedToEnd } } : {}),
    };

    const [entries, total, breakdown, closingWindowAgg, skippedEntries] =
      await Promise.all([
        LedgerEntry.find(entryFilter)
          .populate(
            "transaction",
            "referenceNumber transactionType description status approvedAt"
          )
          .populate("postedBy", "name employeeId")
          .sort({ postedAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        LedgerEntry.countDocuments(entryFilter),
        getAccountBalanceBreakdownPaise(account),
        LedgerEntry.aggregate([
          { $match: windowClosingMatch },
          {
            $group: {
              _id: null,
              balancePaise: {
                $sum: {
                  $cond: [
                    { $eq: ["$entryType", "credit"] },
                    "$amountPaise",
                    { $multiply: ["$amountPaise", -1] },
                  ],
                },
              },
            },
          },
        ]),
        skip > 0
          ? LedgerEntry.find(entryFilter)
              .select("entryType amountPaise")
              .sort({ postedAt: -1, _id: -1 })
              .limit(skip)
              .lean()
          : Promise.resolve([]),
      ]);

    const windowClosingPaise = closingWindowAgg[0]?.balancePaise ?? 0;
    const skippedNetPaise = skippedEntries.reduce(
      (sum, e) =>
        sum + (e.entryType === "credit" ? e.amountPaise : -e.amountPaise),
      0
    );

    let runningPaise = windowClosingPaise - skippedNetPaise;
    const enrichedEntries = entries.map((entry) => {
      const postTxnBalancePaise = runningPaise;
      const signed =
        entry.entryType === "credit" ? entry.amountPaise : -entry.amountPaise;
      runningPaise -= signed;

      return {
        ...entry,
        amount: paiseToRupees(entry.amountPaise || 0),
        runningBalancePaise: postTxnBalancePaise,
        runningBalance: paiseToRupees(postTxnBalancePaise),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        account: {
          _id: account._id,
          accountNumber: account.accountNumber,
          accountType: account.accountType,
          accountMode: account.accountMode,
          modeOfOperation: account.modeOfOperation,
          status: account.status,
          currency: account.currency,
          customer: account.customer,
          branch: account.branch,
        },
        balanceBreakdown: {
          ledgerBalancePaise: breakdown.ledgerBalancePaise,
          ledgerBalance: paiseToRupees(breakdown.ledgerBalancePaise),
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
        },
        entries: enrichedEntries,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get account statement error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load account statement.",
    });
  }
};
