import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import { getEffectiveSystemLimits } from "./branchScope.service.js";
import {
  assertAccountAllowsOperation,
  LedgerError,
  postTransactionToLedger,
} from "./ledger.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { formatRupeesLabel } from "../utils/money.js";

export const ALLOWED_RAILS = ["internal", "neft", "rtgs", "imps", "upi"];

export const TRANSFER_POPULATE = [
  {
    path: "fromAccount",
    select: "accountNumber accountType status currency customer branch savingsProduct",
    populate: [
      { path: "customer", select: "customerCode fullName" },
      { path: "branch", select: "branchCode branchName ifscCode" },
      { path: "savingsProduct", select: "productCode productName" },
    ],
  },
  {
    path: "toAccount",
    select: "accountNumber accountType status currency customer branch savingsProduct",
    populate: [
      { path: "customer", select: "customerCode fullName" },
      { path: "branch", select: "branchCode branchName ifscCode" },
      { path: "savingsProduct", select: "productCode productName" },
    ],
  },
  {
    path: "beneficiary",
    select: "beneficiaryName nickname transferChannel accountNumber ifscCode bankName upiId",
  },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "cancelledBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  { path: "settledBy", select: "name employeeId" },
  { path: "returnedBy", select: "name employeeId" },
  {
    path: "transaction",
    select: "referenceNumber status ledgerPosted channel utrNumber valueDate",
  },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

export const populateTransferById = (id) =>
  Transfer.findById(id).populate(TRANSFER_POPULATE);

export const generateUtrNumber = () =>
  `UTR${Date.now()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

export const assertValidTransferId = (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid transfer ID", 400);
  }
};

export const assertValidReasonText = (
  reason,
  label,
  { enforceMaxLength = true } = {}
) => {
  if (typeof reason !== "string" || !reason.trim()) {
    throw new LedgerError(`${label} reason is required`, 400);
  }
  const trimmed = reason.trim();
  if (enforceMaxLength && trimmed.length > 500) {
    throw new LedgerError(`${label} reason cannot exceed 500 characters`, 400);
  }
  return trimmed.slice(0, 500);
};

export const checkTransferLimits = async ({
  fromAccountId,
  amountPaise,
  excludeTransferId = null,
  session = null,
}) => {
  const sysLimits = await getEffectiveSystemLimits(session);
  const singleLimit = sysLimits.maxSingleTransferPaise;
  if (singleLimit > 0 && amountPaise > singleLimit) {
    throw new LedgerError(
      `Single transfer cannot exceed ${formatRupeesLabel(singleLimit)}`,
      400
    );
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const match = {
    fromAccount: new mongoose.Types.ObjectId(fromAccountId),
    status: { $in: ["pending", "approved"] },
    createdAt: { $gte: startOfDay },
  };

  if (excludeTransferId) {
    match._id = { $ne: new mongoose.Types.ObjectId(excludeTransferId) };
  }

  const agg = Transfer.aggregate([
    { $match: match },
    { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    agg.session(session);
  }

  const accQuery = Account.findById(fromAccountId)
    .populate("savingsProduct", "productName dailyTransferLimitPaise")
    .lean();
  if (session) accQuery.session(session);

  const [todayRows, sourceAcc] = await Promise.all([agg, accQuery]);
  const usedTodayPaise = todayRows[0]?.totalPaise || 0;
  const schemeDailyLimit = sourceAcc?.savingsProduct?.dailyTransferLimitPaise;
  const dailyLimit = Number.isInteger(schemeDailyLimit)
    ? schemeDailyLimit
    : sysLimits.dailyTransferLimitPaise;

  if (dailyLimit === 0) {
    throw new LedgerError(
      `Transfers are disabled for the ${sourceAcc?.savingsProduct?.productName || "selected"} scheme`,
      400
    );
  }

  if (usedTodayPaise + amountPaise > dailyLimit) {
    throw new LedgerError(
      `Daily transfer limit of ${formatRupeesLabel(dailyLimit)} exceeded`,
      400
    );
  }
};

export const validateRailAmountLimits = (paymentRail, amountPaise) => {
  if (paymentRail === "rtgs" && amountPaise < 20000000) {
    throw new LedgerError(
      "RTGS transfers require a minimum amount of ₹2,00,000.00.",
      400
    );
  }
  if (paymentRail === "imps" && amountPaise > 50000000) {
    throw new LedgerError(
      "IMPS transfers cannot exceed ₹5,00,000.00 per transaction.",
      400
    );
  }
  if (paymentRail === "upi" && amountPaise > 10000000) {
    throw new LedgerError(
      "UPI transfers cannot exceed ₹1,00,000.00 per transaction.",
      400
    );
  }
};

export const resolveInternalTransferDestination = async ({
  sourceAccount,
  toAccountId,
  resolvedBeneficiary,
  transferScope,
}) => {
  const targetId = toAccountId || resolvedBeneficiary?.internalAccount;
  if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
    throw new LedgerError(
      "Valid destination account is required for internal transfers",
      400
    );
  }

  if (targetId.toString() === sourceAccount._id.toString()) {
    throw new LedgerError(
      "Source and destination accounts cannot be the same",
      400
    );
  }

  const destAccount = await Account.findById(targetId).populate(
    "customer",
    "homeBranch"
  );
  if (!destAccount) {
    throw new LedgerError("Destination account not found", 404);
  }
  assertAccountAllowsOperation(destAccount, "credit");

  const srcBranchId =
    sourceAccount.branch?.toString() ||
    sourceAccount.customer?.homeBranch?.toString() ||
    "";
  const dstBranchId =
    destAccount.branch?.toString() ||
    destAccount.customer?.homeBranch?.toString() ||
    "";

  const resolvedScope =
    srcBranchId && dstBranchId
      ? srcBranchId === dstBranchId
        ? "same_branch"
        : "inter_branch"
      : transferScope === "inter_branch"
        ? "inter_branch"
        : "same_branch";

  return {
    resolvedToAccount: destAccount._id,
    resolvedScope,
  };
};

export const resolveExternalTransferDetails = ({
  paymentRail,
  resolvedBeneficiary,
  externalRecipient,
}) => {
  const simulationNote = `Outward ${paymentRail.toUpperCase()} clearing: routed via GL 2004 (Outward Clearing Payable) until settled with Nostro/RBI switch (GL 1002).`;

  const rawRecipient = resolvedBeneficiary
    ? {
        name: resolvedBeneficiary.beneficiaryName,
        accountNumber: resolvedBeneficiary.accountNumber,
        ifscCode: resolvedBeneficiary.ifscCode,
        bankName: resolvedBeneficiary.bankName,
        upiId: resolvedBeneficiary.upiId,
      }
    : externalRecipient || {};

  if (!rawRecipient.name?.trim()) {
    throw new LedgerError(
      "Recipient name is required for external payment rails",
      400
    );
  }

  if (paymentRail === "upi") {
    const upiVal = rawRecipient.upiId?.trim() || "";
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(upiVal)) {
      throw new LedgerError(
        "Valid recipient UPI ID (e.g. name@bank) is required",
        400
      );
    }
  } else {
    const ifscVal = rawRecipient.ifscCode?.trim().toUpperCase() || "";
    if (!rawRecipient.accountNumber?.trim() || !ifscVal || !rawRecipient.bankName?.trim()) {
      throw new LedgerError(
        "Recipient account number, IFSC code, and bank name are required",
        400
      );
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscVal)) {
      throw new LedgerError(
        "Valid 11-character IFSC code (e.g. SBIN0001234) is required",
        400
      );
    }
  }

  return {
    resolvedScope: "external_simulated",
    simulationNote,
    recipientSnapshot: {
      name: rawRecipient.name.trim(),
      accountNumber: rawRecipient.accountNumber?.trim() || "",
      ifscCode: rawRecipient.ifscCode?.trim().toUpperCase() || "",
      bankName: rawRecipient.bankName?.trim() || "",
      upiId: rawRecipient.upiId?.trim().toLowerCase() || "",
    },
  };
};

export const postReversalContraEntry = async ({
  transfer,
  reversalTxId,
  isInternal,
  glCode,
  counterpartyLabel,
  description,
  initiatedBy,
  approvedBy,
  now,
  session,
}) => {
  const [reversalTx] = await Transaction.create(
    [
      {
        _id: reversalTxId,
        referenceNumber: generateTransactionReference(),
        transactionType: isInternal ? "transfer" : "deposit",
        category: "reversal",
        channel: isInternal ? "internal" : transfer.paymentRail,
        settlementGlCode: glCode,
        counterpartyLabel,
        utrNumber: transfer.utrNumber || "",
        valueDate: now,
        fromAccount: isInternal ? transfer.toAccount : null,
        toAccount: transfer.fromAccount,
        amount: transfer.amount,
        amountPaise: transfer.amountPaise,
        currency: transfer.currency,
        description,
        status: "approved",
        initiatedBy,
        approvedBy,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await postTransactionToLedger({
    transaction: reversalTx,
    postedBy: approvedBy,
    session,
  });

  if (transfer.transaction) {
    await Transaction.findByIdAndUpdate(
      transfer.transaction,
      { $set: { status: "reversed" } },
      { session }
    );
  }
};

export const handleTransferError = (res, error, { logLabel, fallbackMessage }) => {
  if (error instanceof LedgerError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.extra || {}),
    });
  }

  console.error(logLabel, error);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
};
