import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import Withdrawal from "../models/Withdrawal.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  computePayloadHash,
} from "./branchScope.service.js";
import { parseCashDenominations } from "./depositHelpers.service.js";
import {
  assertAccountAllowsOperation,
  assertSufficientWithdrawableBalance,
  LedgerError,
} from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import {
  checkWithdrawalLimits,
  normalizeWithdrawalDoc,
  populateWithdrawalById,
  resolveWithdrawalPanDeclaration,
  validateWithdrawalChequeDate,
  WITHDRAWAL_POPULATE,
} from "./withdrawalHelpers.service.js";
import { generateWithdrawalReference } from "../utils/generateReferenceCode.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const createWithdrawalRequest = async ({
  body,
  idempotencyKeyHeader,
  user,
}) => {
  const {
    accountId,
    withdrawalMode = "cash",
    amount,
    payeeName,
    isThirdParty,
    collectorPhone,
    collectorIdType,
    collectorIdNumber,
    signatureVerified,
    cashDenominations,
    panDeclaration,
    panReference,
    chequeNumber,
    chequeDate,
    chequeBearerType,
    transferRail,
    payoutReference,
    beneficiaryBank,
    beneficiaryAccount,
    beneficiaryIfsc,
    remarks,
  } = body;

  const payloadHash = computePayloadHash({
    accountId: String(accountId || ""),
    withdrawalMode: String(withdrawalMode || ""),
    amount: Number(amount) || 0,
    chequeNumber:
      withdrawalMode === "cheque" ? String(chequeNumber || "").trim() : "",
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

    const existing = await Withdrawal.findOne({ idempotencyKey }).populate(
      WITHDRAWAL_POPULATE
    );
    if (existing) {
      if (existing.initiatedBy?._id?.toString() !== user._id.toString()) {
        throw new LedgerError("Idempotency key is already in use", 409);
      }
      if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
        throw new LedgerError(
          "Idempotency key cannot be reused with different withdrawal details",
          409
        );
      }

      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Withdrawal request already exists",
        data: existing,
      };
    }
  }

  if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
    throw new LedgerError("Valid account ID is required", 400);
  }

  if (!["cash", "cheque", "transfer"].includes(withdrawalMode)) {
    throw new LedgerError(
      "Withdrawal mode must be cash, cheque, or transfer",
      400
    );
  }

  let amountPaise;
  try {
    amountPaise = rupeesToPaise(amount);
  } catch (validationError) {
    throw new LedgerError(validationError.message, 400);
  }

  if (withdrawalMode === "cheque" && !chequeNumber?.trim()) {
    throw new LedgerError(
      "Cheque number is required for cheque withdrawals",
      400
    );
  }

  const parsedChequeDate = validateWithdrawalChequeDate(chequeDate, withdrawalMode);
  const normalizedDenominations =
    withdrawalMode === "cash"
      ? parseCashDenominations(cashDenominations, amountPaise, "payout amount")
      : [];

  const thirdPartyFlag = Boolean(isThirdParty);
  if (
    (withdrawalMode === "cash" || withdrawalMode === "cheque") &&
    thirdPartyFlag &&
    (!payeeName?.trim() || (!collectorPhone?.trim() && !collectorIdNumber?.trim()))
  ) {
    throw new LedgerError(
      "Bearer / third-party payouts require Collector Name and Mobile Number or ID Proof reference.",
      400
    );
  }

  const session = await mongoose.startSession();
  let createdWithdrawalId = null;

  try {
    await session.withTransaction(async () => {
      await Account.updateOne(
        { _id: accountId },
        { $inc: { balanceLockVersion: 1 } },
        { session }
      );

      const account = await Account.findById(accountId)
        .populate("customer", "homeBranch fullName panMasked taxIdType kycStatus")
        .session(session);
      if (!account) {
        throw new LedgerError("Account not found", 404);
      }

      await assertAccountInUserBranch(user, account, session);
      assertAccountAllowsOperation(account, "debit");

      const { resolvedPanDeclaration, resolvedPanRef } =
        withdrawalMode === "cash"
          ? resolveWithdrawalPanDeclaration({
              amountPaise,
              custPanMasked: account.customer?.panMasked || "",
              panDeclaration,
              panReference,
            })
          : { resolvedPanDeclaration: "not_required", resolvedPanRef: "" };

      await assertSufficientWithdrawableBalance({
        account,
        amountPaise,
        session,
      });

      await checkWithdrawalLimits({
        accountId: account._id,
        amountPaise,
        session,
      });

      const [created] = await Withdrawal.create(
        [
          {
            withdrawalReference: generateWithdrawalReference(),
            account: account._id,
            customer: account.customer?._id || account.customer,
            withdrawalMode,
            amount: paiseToRupees(amountPaise),
            amountPaise,
            payeeName:
              payeeName?.trim() ||
              (!thirdPartyFlag && account.customer?.fullName
                ? account.customer.fullName
                : ""),
            isThirdParty: thirdPartyFlag,
            collectorPhone: thirdPartyFlag ? String(collectorPhone || "").trim() : "",
            collectorIdType: thirdPartyFlag
              ? String(collectorIdType || "").trim()
              : "",
            collectorIdNumber: thirdPartyFlag
              ? String(collectorIdNumber || "").trim()
              : "",
            signatureVerified: Boolean(signatureVerified),
            cashDenominations: normalizedDenominations,
            panDeclaration: resolvedPanDeclaration,
            panReference: resolvedPanRef,
            chequeNumber: withdrawalMode === "cheque" ? chequeNumber.trim() : "",
            chequeDate: withdrawalMode === "cheque" ? parsedChequeDate : null,
            chequeBearerType:
              withdrawalMode === "cheque"
                ? String(chequeBearerType || (thirdPartyFlag ? "bearer" : "self")).trim()
                : "",
            transferRail:
              withdrawalMode === "transfer" ? String(transferRail || "").trim() : "",
            payoutReference:
              withdrawalMode === "transfer" ? String(payoutReference || "").trim() : "",
            beneficiaryBank:
              withdrawalMode === "transfer" ? String(beneficiaryBank || "").trim() : "",
            beneficiaryAccount:
              withdrawalMode === "transfer"
                ? String(beneficiaryAccount || "").trim()
                : "",
            beneficiaryIfsc:
              withdrawalMode === "transfer"
                ? String(beneficiaryIfsc || "").trim().toUpperCase()
                : "",
            remarks: remarks?.trim() || "",
            status: "pending",
            initiatedBy: user._id,
            ...(idempotencyKey
              ? { idempotencyKey, idempotencyHash: payloadHash }
              : {}),
          },
        ],
        { session }
      );
      createdWithdrawalId = created._id;
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey && idempotencyKey) {
      const existing = await Withdrawal.findOne({ idempotencyKey }).populate(
        WITHDRAWAL_POPULATE
      );
      if (existing && existing.initiatedBy?._id?.toString() === user._id.toString()) {
        return {
          statusCode: 200,
          idempotentReplay: true,
          message: "Withdrawal request already exists",
          data: existing,
        };
      }
      throw new LedgerError("Idempotency key is already in use", 409);
    }
    throw error;
  } finally {
    await session.endSession();
  }

  const populated = await populateWithdrawalById(createdWithdrawalId);
  return {
    statusCode: 201,
    idempotentReplay: false,
    message: "Withdrawal request created successfully",
    data: populated,
  };
};

export const listWithdrawalsForUser = async ({ query, user }) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));

  const {
    status,
    withdrawalMode,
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
  if (withdrawalMode) conditions.push({ withdrawalMode });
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
      { withdrawalReference: regex },
      { receiptNumber: regex },
      { chequeNumber: regex },
      { payoutReference: regex },
      { payeeName: regex },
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

  const [withdrawals, total, summaryAgg] = await Promise.all([
    Withdrawal.find(filter)
      .populate(WITHDRAWAL_POPULATE)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Withdrawal.countDocuments(filter),
    Withdrawal.aggregate([
      { $match: branchOnlyFilter },
      {
        $group: {
          _id: null,
          pendingCount: {
            $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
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
                    { $eq: ["$withdrawalMode", "cash"] },
                    { $gte: ["$approvedAt", startOfToday] },
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
          approvedTodayTotalPaise: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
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
    data: withdrawals.map(normalizeWithdrawalDoc),
    summary: {
      pendingCount: rawSummary.pendingCount || 0,
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayCashAmount: (rawSummary.approvedTodayCashPaise || 0) / 100,
      approvedTodayTotalAmount: (rawSummary.approvedTodayTotalPaise || 0) / 100,
    },
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const fetchWithdrawalByIdForUser = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid withdrawal ID");

  const withdrawal = await populateWithdrawalById(id);
  if (!withdrawal) {
    throw new LedgerError("Withdrawal not found", 404);
  }

  await assertAccountInUserBranch(
    user,
    withdrawal.account?._id || withdrawal.account
  );
  return withdrawal;
};
