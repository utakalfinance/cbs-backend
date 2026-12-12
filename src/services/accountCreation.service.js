import mongoose from "mongoose";
import Account, { buildStructuredAccountNumber } from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import { PERMISSIONS } from "../config/permissions.js";
import { ensureDefaultSavingsProducts } from "../controllers/savingsProduct.controller.js";
import {
  ACCOUNT_MODES,
  ACCOUNT_POPULATE,
  ACCOUNT_TYPES,
  ALLOWED_TURNOVER_BANDS,
  assertHolderKycDocuments,
  formatAccountForUser,
  getAgeYears,
  MANUAL_ACCOUNT_TYPES,
  parseAndValidateNominee,
  parseInitialDeposit,
  resolveAccountServices,
  resolveSavingsProductForAccount,
  validateCorporateSignatories,
  validateJointHolders,
} from "./accountValidation.service.js";
import {
  computePayloadHash,
  hasRolePermission,
  resolveUserBranch,
} from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";
import { generateDepositReference } from "../utils/generateReferenceCode.js";

export const createAccountApplication = async ({
  body,
  idempotencyKeyHeader,
  user,
}) => {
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
  } = body;

  const payloadHash = computePayloadHash({
    customerId: String(customerId || ""),
    accountType: String(accountType || ""),
    savingsProductId: String(savingsProductId || ""),
    accountMode: String(accountMode || ""),
    initialAmount: initialDeposit?.amount ? Number(initialDeposit.amount) : 0,
  });

  const rawIdempotencyKey = idempotencyKeyHeader ?? body.idempotencyKey;
  let idempotencyKey;

  if (
    rawIdempotencyKey !== undefined &&
    rawIdempotencyKey !== null &&
    String(rawIdempotencyKey).trim() !== ""
  ) {
    idempotencyKey = String(rawIdempotencyKey).trim();
    if (idempotencyKey.length > 128) {
      throw new LedgerError("Idempotency key cannot exceed 128 characters.", 400);
    }

    const existing = await Account.findOne({ idempotencyKey })
      .populate(ACCOUNT_POPULATE)
      .lean();

    if (existing) {
      if (String(existing.createdBy?._id || existing.createdBy) !== String(user._id)) {
        throw new LedgerError("Idempotency key is already in use.", 409);
      }
      if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
        throw new LedgerError(
          "Idempotency key cannot be reused with different account details.",
          409
        );
      }
      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Account application already exists.",
        data: formatAccountForUser(existing, user),
      };
    }
  }

  if (!customerId || !accountType) {
    throw new LedgerError("Customer ID and account type are required.", 400);
  }
  if (!mongoose.isValidObjectId(customerId)) {
    throw new LedgerError("Invalid customer ID.", 400);
  }
  if (!ACCOUNT_TYPES.includes(accountType)) {
    throw new LedgerError("Invalid account type.", 400);
  }
  if (!MANUAL_ACCOUNT_TYPES.includes(accountType)) {
    throw new LedgerError(
      "Fixed Deposit and Recurring Deposit accounts must be opened through the Term Deposits module.",
      400
    );
  }
  if (!ACCOUNT_MODES.includes(accountMode)) {
    throw new LedgerError("Invalid account mode.", 400);
  }
  if (!ALLOWED_TURNOVER_BANDS.includes(String(expectedMonthlyTurnover || ""))) {
    throw new LedgerError("Invalid expected monthly turnover range.", 400);
  }

  const customer = await Customer.findOne({ _id: customerId, status: "active" });
  if (!customer) {
    throw new LedgerError("Active customer not found.", 404);
  }
  if (customer.approvalStatus !== "approved") {
    throw new LedgerError(
      "Customer onboarding must be approved before opening an account.",
      400
    );
  }
  if (customer.membershipStatus !== "active") {
    throw new LedgerError(
      "Active paid membership (₹200) is required before opening an account.",
      400
    );
  }
  if (customer.kycStatus !== "verified") {
    throw new LedgerError(
      "Customer KYC must be verified before opening an account.",
      400
    );
  }

  assertHolderKycDocuments(customer, "Primary customer");

  const userBranch = await resolveUserBranch(user);
  if (
    !hasRolePermission(user?.role, PERMISSIONS.ACCOUNT_VIEW_ALL_BRANCHES) &&
    userBranch &&
    customer.homeBranch &&
    String(customer.homeBranch) !== String(userBranch._id)
  ) {
    throw new LedgerError(
      "You can only open accounts for customers in your assigned branch.",
      403
    );
  }

  const isCorporateCustomer = customer.customerType === "corporate";
  if (isCorporateCustomer && accountType !== "current") {
    throw new LedgerError(
      "Corporate / business customers must open a Current Account.",
      400
    );
  }
  if (isCorporateCustomer && accountMode !== "corporate") {
    throw new LedgerError(
      "Corporate customers must use Corporate account mode.",
      400
    );
  }
  if (!isCorporateCustomer && accountMode === "corporate") {
    throw new LedgerError(
      "Corporate account mode is only permitted for Corporate customers.",
      400
    );
  }

  const customerAge = customer.dateOfBirth
    ? getAgeYears(new Date(customer.dateOfBirth))
    : null;
  const isMinorCustomer =
    customer.customerType === "minor" || (customerAge !== null && customerAge < 18);

  if (isMinorCustomer && accountType !== "savings") {
    throw new LedgerError("Minor customers can only open a Savings account.", 400);
  }
  if (isMinorCustomer && accountMode !== "minor") {
    throw new LedgerError(
      "Minor customers can only open an account in Minor mode.",
      400
    );
  }

  if (accountMode === "minor") {
    if (!isMinorCustomer) {
      throw new LedgerError(
        "Minor account mode is only permitted for customers under 18 years of age.",
        400
      );
    }
    if (!customer.guardian?.name?.trim() || !customer.guardian?.relationship?.trim()) {
      throw new LedgerError(
        "Customer guardian details must be on file before opening a minor account.",
        400
      );
    }
  }

  const parsedNomineeState =
    accountMode === "corporate"
      ? { nomineeOptOut: true, nominee: undefined }
      : parseAndValidateNominee({
          nominee,
          nomineeOptOut,
          requireExplicitChoice: false,
        });

  let resolvedModeOfOperation =
    accountMode === "minor" ? "minor_with_guardian" : "single";
  let resolvedJointHolders = [];
  let resolvedSignatories = [];

  if (accountMode === "corporate") {
    ({ resolvedModeOfOperation, resolvedSignatories } = validateCorporateSignatories({
      modeOfOperation,
      authorizedSignatories,
    }));
  }

  if (accountMode === "joint") {
    ({ resolvedModeOfOperation, resolvedJointHolders } = await validateJointHolders({
      primaryCustomerId: customer._id,
      modeOfOperation,
      jointHolders,
    }));
  }

  await ensureDefaultSavingsProducts(user._id);

  const savingsProduct = await resolveSavingsProductForAccount({
    savingsProductId,
    accountType,
    accountMode,
    customer,
    customerAge,
    isCorporateCustomer,
    isMinorCustomer,
  });

  const requiresEdd = Boolean(customer.pepFlag || customer.riskCategory === "high");
  const cleanEddRemarks = String(eddRemarks || "").trim();
  if (requiresEdd && cleanEddRemarks.length < 10) {
    throw new LedgerError(
      "Enhanced Due Diligence (EDD) remarks (minimum 10 characters) are mandatory for High-Risk or PEP customers.",
      400
    );
  }

  const parsedInitialDeposit = parseInitialDeposit(initialDeposit, customer.fullName);
  const resolvedServices = resolveAccountServices({
    services,
    accountMode,
    accountType,
    savingsProduct,
  });

  const existingPending = await Account.exists({
    customer: customer._id,
    accountType,
    status: "pending",
  });
  if (existingPending) {
    throw new LedgerError(
      `This customer already has a pending ${accountType} account application.`,
      409
    );
  }

  const resolvedBranchId = customer.homeBranch || userBranch?._id || null;
  let resolvedBranchCode = userBranch?.branchCode || "";
  if (
    resolvedBranchId &&
    (!userBranch || String(resolvedBranchId) !== String(userBranch._id))
  ) {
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
                    changedBy: user._id,
                    changedAt: now,
                  },
                ],
                createdBy: user._id,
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
              initiatedBy: user._id,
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

  return {
    statusCode: 201,
    idempotentReplay: false,
    message: parsedInitialDeposit
      ? "Account application and initial funding deposit created successfully."
      : "Account application created successfully.",
    data: formatAccountForUser(populatedAccount, user),
  };
};
