import mongoose from "mongoose";
import Account from "../models/Account.js";
import Withdrawal from "../models/Withdrawal.js";
import { getEffectiveSystemLimits } from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";
import { formatRupeesLabel } from "../utils/money.js";

export const WITHDRAWAL_POPULATE = [
  {
    path: "account",
    select: "accountNumber accountType status currency branch customer savingsProduct",
    populate: [
      { path: "branch", select: "branchCode branchName ifscCode" },
      {
        path: "customer",
        select: "customerCode fullName phone email taxIdType panMasked kycStatus",
      },
      { path: "savingsProduct", select: "productCode productName schemeCategory" },
    ],
  },
  {
    path: "customer",
    select: "customerCode fullName phone email taxIdType panMasked kycStatus",
  },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "cancelledBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  {
    path: "transaction",
    select: "referenceNumber status ledgerPosted channel utrNumber valueDate",
  },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

export const normalizeWithdrawalDoc = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  if (!obj.customer && obj.account?.customer) {
    obj.customer = obj.account.customer;
  }
  return obj;
};

export const populateWithdrawalById = async (id) => {
  const doc = await Withdrawal.findById(id).populate(WITHDRAWAL_POPULATE);
  return normalizeWithdrawalDoc(doc);
};

export const checkWithdrawalLimits = async ({
  accountId,
  amountPaise,
  excludeWithdrawalId = null,
  session = null,
}) => {
  const sysLimits = await getEffectiveSystemLimits(session);
  const singleLimit = sysLimits.maxSingleWithdrawalPaise;
  if (singleLimit > 0 && amountPaise > singleLimit) {
    throw new LedgerError(
      `Single withdrawal cannot exceed ${formatRupeesLabel(singleLimit)}`,
      400
    );
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const match = {
    account: new mongoose.Types.ObjectId(accountId),
    status: { $in: ["pending", "approved"] },
    createdAt: { $gte: startOfDay },
  };

  if (excludeWithdrawalId) {
    match._id = { $ne: new mongoose.Types.ObjectId(excludeWithdrawalId) };
  }

  const agg = Withdrawal.aggregate([
    { $match: match },
    { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    agg.session(session);
  }

  const accQuery = Account.findById(accountId)
    .populate("savingsProduct", "productName dailyWithdrawalLimitPaise")
    .lean();
  if (session) accQuery.session(session);

  const [todayRows, accountDoc] = await Promise.all([agg, accQuery]);
  const usedTodayPaise = todayRows[0]?.totalPaise || 0;
  const schemeDailyLimit = accountDoc?.savingsProduct?.dailyWithdrawalLimitPaise;
  const dailyLimit = Number.isInteger(schemeDailyLimit)
    ? schemeDailyLimit
    : sysLimits.dailyWithdrawalLimitPaise;

  if (dailyLimit === 0) {
    throw new LedgerError(
      `Withdrawals are disabled for the ${accountDoc?.savingsProduct?.productName || "selected"} scheme`,
      400
    );
  }

  if (usedTodayPaise + amountPaise > dailyLimit) {
    throw new LedgerError(
      `Daily withdrawal limit of ${formatRupeesLabel(dailyLimit)} exceeded`,
      400
    );
  }
};

export const validateWithdrawalChequeDate = (chequeDate, withdrawalMode) => {
  if (!chequeDate) return null;
  const parsedChequeDate = new Date(chequeDate);
  if (Number.isNaN(parsedChequeDate.getTime())) {
    throw new LedgerError("Please provide a valid cheque date", 400);
  }
  if (withdrawalMode === "cheque") {
    const staleCutoff = new Date();
    staleCutoff.setMonth(staleCutoff.getMonth() - 3);
    staleCutoff.setHours(0, 0, 0, 0);
    if (parsedChequeDate < staleCutoff) {
      throw new LedgerError(
        "Stale cheque: cheque date cannot be older than 3 months.",
        400
      );
    }
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    if (parsedChequeDate > endOfToday) {
      throw new LedgerError(
        "Post-dated cheques cannot be encashed before cheque date.",
        400
      );
    }
  }
  return parsedChequeDate;
};

export const resolveWithdrawalPanDeclaration = ({
  amountPaise,
  custPanMasked,
  panDeclaration,
  panReference,
}) => {
  if (amountPaise < 5000000) {
    return { resolvedPanDeclaration: "not_required", resolvedPanRef: "" };
  }
  if (panDeclaration === "form_60") {
    return { resolvedPanDeclaration: "form_60", resolvedPanRef: "FORM-60" };
  }
  if (panDeclaration === "pan_provided") {
    const cleanPan = String(panReference || "").trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
      throw new LedgerError(
        "Valid 10-character PAN (e.g. ABCDE1234F) is required when declaring PAN on a high-value cash payout.",
        400
      );
    }
    return {
      resolvedPanDeclaration: "pan_provided",
      resolvedPanRef: `${cleanPan.slice(0, 5)}****${cleanPan.slice(-1)}`,
    };
  }
  if (custPanMasked) {
    return { resolvedPanDeclaration: "pan_on_file", resolvedPanRef: custPanMasked };
  }
  throw new LedgerError(
    "High-value cash payout control: Cash withdrawals of ₹50,000 or more require Customer PAN on file, valid PAN entry, or Form 60 declaration.",
    400
  );
};
