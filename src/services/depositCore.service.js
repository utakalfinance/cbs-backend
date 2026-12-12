import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  computePayloadHash,
} from "./branchScope.service.js";
import {
  DEPOSIT_POPULATE,
  MODE_TO_DEPOSIT_TYPE,
  normalizeDepositDoc,
  parseAndValidateChequeDate,
  parseCashDenominations,
  populateDepositById,
  resolveCashPanDeclaration,
} from "./depositHelpers.service.js";
import { assertAccountAllowsOperation, LedgerError } from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import { generateDepositReference } from "../utils/generateReferenceCode.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const createDepositRequest = async ({
  body,
  idempotencyKeyHeader,
  user,
}) => {
  const {
    accountId,
    paymentMode,
    depositType,
    amount,
    depositorName,
    isThirdParty,
    depositorPhone,
    depositorIdType,
    depositorIdNumber,
    cashDenominations,
    panDeclaration,
    panReference,
    chequeNumber,
    chequeDate,
    bankName,
    chequeIfsc,
    drawerName,
    transferRail,
    utrReference,
    remitterName,
    remitterBank,
    remarks,
  } = body;

  const payloadHash = computePayloadHash({
    accountId: String(accountId || ""),
    paymentMode: String(paymentMode || ""),
    amount: Number(amount) || 0,
    chequeNumber: paymentMode === "cheque" ? String(chequeNumber || "").trim() : "",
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
      throw new LedgerError("Idempotency key cannot exceed 128 characters", 400);
    }

    const existing = await Deposit.findOne({ idempotencyKey }).populate(
      DEPOSIT_POPULATE
    );
    if (existing) {
      if (existing.initiatedBy?._id?.toString() !== user._id.toString()) {
        throw new LedgerError("Idempotency key is already in use", 409);
      }
      if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
        throw new LedgerError(
          "Idempotency key cannot be reused with different deposit details",
          409
        );
      }

      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Deposit request already exists",
        data: existing,
      };
    }
  }

  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw new LedgerError("Valid account ID is required", 400);
  }

  if (!MODE_TO_DEPOSIT_TYPE[paymentMode]) {
    throw new LedgerError("Payment mode must be cash, cheque, or transfer", 400);
  }

  const expectedDepositType = MODE_TO_DEPOSIT_TYPE[paymentMode];
  if (depositType && depositType !== expectedDepositType) {
    throw new LedgerError("Deposit type does not match payment mode", 400);
  }

  let amountPaise;
  try {
    amountPaise = rupeesToPaise(amount);
  } catch (validationError) {
    throw new LedgerError(validationError.message, 400);
  }

  if (paymentMode === "cheque" && (!chequeNumber?.trim() || !bankName?.trim())) {
    throw new LedgerError(
      "Cheque number and bank name are required for cheque deposits",
      400
    );
  }

  const parsedChequeDate = parseAndValidateChequeDate(chequeDate, paymentMode);

  const account = await Account.findById(accountId).populate(
    "customer",
    "homeBranch fullName panMasked taxIdType kycStatus"
  );
  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  await assertAccountInUserBranch(user, account);
  assertAccountAllowsOperation(account, "credit");

  const normalizedDenominations =
    paymentMode === "cash"
      ? parseCashDenominations(cashDenominations, amountPaise)
      : [];

  const { resolvedPanDeclaration, resolvedPanRef } =
    paymentMode === "cash"
      ? resolveCashPanDeclaration({
          amountPaise,
          custPanMasked: account.customer?.panMasked || "",
          panDeclaration,
          panReference,
        })
      : { resolvedPanDeclaration: "not_required", resolvedPanRef: "" };

  const thirdPartyFlag = Boolean(isThirdParty);
  if (
    paymentMode === "cash" &&
    thirdPartyFlag &&
    (!depositorName?.trim() || (!depositorPhone?.trim() && !depositorIdNumber?.trim()))
  ) {
    throw new LedgerError(
      "Third-party cash deposits require Depositor Name and Mobile Number or ID Proof reference.",
      400
    );
  }

  let deposit;
  try {
    deposit = await Deposit.create({
      depositReference: generateDepositReference(),
      account: account._id,
      customer: account.customer?._id || account.customer,
      depositType: expectedDepositType,
      paymentMode,
      amount: paiseToRupees(amountPaise),
      amountPaise,
      depositorName:
        depositorName?.trim() ||
        (!thirdPartyFlag && account.customer?.fullName ? account.customer.fullName : ""),
      isThirdParty: thirdPartyFlag,
      depositorPhone: thirdPartyFlag ? String(depositorPhone || "").trim() : "",
      depositorIdType: thirdPartyFlag ? String(depositorIdType || "").trim() : "",
      depositorIdNumber: thirdPartyFlag ? String(depositorIdNumber || "").trim() : "",
      cashDenominations: normalizedDenominations,
      panDeclaration: resolvedPanDeclaration,
      panReference: resolvedPanRef,
      chequeNumber: paymentMode === "cheque" ? chequeNumber.trim() : "",
      chequeDate: paymentMode === "cheque" ? parsedChequeDate : null,
      bankName: paymentMode === "cheque" ? bankName.trim() : "",
      chequeIfsc:
        paymentMode === "cheque" ? String(chequeIfsc || "").trim().toUpperCase() : "",
      drawerName: paymentMode === "cheque" ? String(drawerName || "").trim() : "",
      transferRail:
        paymentMode === "transfer" ? String(transferRail || "").trim() : "",
      utrReference:
        paymentMode === "transfer" ? String(utrReference || "").trim() : "",
      remitterName:
        paymentMode === "transfer" ? String(remitterName || "").trim() : "",
      remitterBank:
        paymentMode === "transfer" ? String(remitterBank || "").trim() : "",
      remarks: remarks?.trim() || "",
      status: "pending",
      initiatedBy: user._id,
      ...(idempotencyKey ? { idempotencyKey, idempotencyHash: payloadHash } : {}),
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey && idempotencyKey) {
      const existing = await Deposit.findOne({ idempotencyKey }).populate(
        DEPOSIT_POPULATE
      );
      if (existing && existing.initiatedBy?._id?.toString() === user._id.toString()) {
        return {
          statusCode: 200,
          idempotentReplay: true,
          message: "Deposit request already exists",
          data: existing,
        };
      }
      throw new LedgerError("Idempotency key is already in use", 409);
    }
    throw error;
  }

  const populatedDeposit = await populateDepositById(deposit._id);
  return {
    statusCode: 201,
    idempotentReplay: false,
    message: "Deposit request created successfully",
    data: populatedDeposit,
  };
};

export const listDepositsForUser = async ({ query, user }) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));

  const {
    status,
    paymentMode,
    clearingStatus,
    reversalStatus,
    accountId,
    fromDate,
    toDate,
    search,
  } = query;
  const conditions = [];

  const branchFilter = await buildAccountBranchFilter(user, ["account"]);
  if (Object.keys(branchFilter).length > 0) {
    conditions.push(branchFilter);
  }

  if (status) conditions.push({ status });
  if (paymentMode) conditions.push({ paymentMode });
  if (clearingStatus) conditions.push({ clearingStatus });
  if (reversalStatus) conditions.push({ reversalStatus });

  if (fromDate || toDate) {
    const range = {};
    if (fromDate) {
      const s = new Date(fromDate);
      if (!Number.isNaN(s.getTime())) range.$gte = s;
    }
    if (toDate) {
      const e = new Date(toDate);
      if (!Number.isNaN(e.getTime())) {
        e.setHours(23, 59, 59, 999);
        range.$lte = e;
      }
    }
    if (Object.keys(range).length > 0) {
      conditions.push({ createdAt: range });
    }
  }

  if (accountId) {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      throw new LedgerError("Invalid account ID", 400);
    }
    conditions.push({ account: accountId });
  }

  if (search?.trim()) {
    const escaped = search
      .trim()
      .slice(0, 100)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = { $regex: escaped, $options: "i" };

    const [matchedAccounts, matchedCustomers] = await Promise.all([
      Account.find({ accountNumber: regex }).select("_id").limit(30).lean(),
      Customer.find({
        $or: [{ fullName: regex }, { customerCode: regex }],
      })
        .select("_id")
        .limit(30)
        .lean(),
    ]);

    const orClauses = [
      { depositReference: regex },
      { receiptNumber: regex },
      { chequeNumber: regex },
      { utrReference: regex },
      { depositorName: regex },
    ];
    if (matchedAccounts.length > 0) {
      orClauses.push({ account: { $in: matchedAccounts.map((a) => a._id) } });
    }
    if (matchedCustomers.length > 0) {
      orClauses.push({ customer: { $in: matchedCustomers.map((c) => c._id) } });
    }

    conditions.push({ $or: orClauses });
  }

  const filter = conditions.length > 0 ? { $and: conditions } : {};
  const branchOnlyFilter = Object.keys(branchFilter).length > 0 ? branchFilter : {};
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [deposits, total, summaryAgg] = await Promise.all([
    Deposit.find(filter)
      .populate(DEPOSIT_POPULATE)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Deposit.countDocuments(filter),
    Deposit.aggregate([
      { $match: branchOnlyFilter },
      {
        $group: {
          _id: null,
          pendingCount: {
            $sum: { $cond: [{ $in: ["$status", ["pending", "verified"]] }, 1, 0] },
          },
          pendingClearingCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $eq: ["$clearingStatus", "pending_clearing"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          pendingClearingPaise: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $eq: ["$clearingStatus", "pending_clearing"] },
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
          reversalPendingCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $eq: ["$reversalStatus", "pending"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          approvedTodayCashPaise: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $eq: ["$paymentMode", "cash"] },
                    { $gte: ["$approvedAt", startOfToday] },
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  const rawSummary = summaryAgg[0] || {};
  return {
    data: deposits.map(normalizeDepositDoc),
    summary: {
      pendingCount: rawSummary.pendingCount || 0,
      pendingClearingCount: rawSummary.pendingClearingCount || 0,
      pendingClearingAmount: (rawSummary.pendingClearingPaise || 0) / 100,
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayCashAmount: (rawSummary.approvedTodayCashPaise || 0) / 100,
    },
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const fetchDepositByIdForUser = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid deposit ID");

  const deposit = await populateDepositById(id);
  if (!deposit) {
    throw new LedgerError("Deposit not found", 404);
  }

  await assertAccountInUserBranch(user, deposit.account?._id || deposit.account);
  return deposit;
};
