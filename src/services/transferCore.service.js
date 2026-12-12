import mongoose from "mongoose";
import Account from "../models/Account.js";
import Beneficiary from "../models/Beneficiary.js";
import Customer from "../models/Customer.js";
import Transfer from "../models/Transfer.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  canBypassBranchScope,
  computePayloadHash,
  getBranchScopedAccountIds,
} from "./branchScope.service.js";
import {
  assertAccountAllowsOperation,
  assertSufficientWithdrawableBalance,
  LedgerError,
} from "./ledger.service.js";
import {
  ALLOWED_RAILS,
  assertValidTransferId,
  checkTransferLimits,
  populateTransferById,
  resolveExternalTransferDetails,
  resolveInternalTransferDestination,
  TRANSFER_POPULATE,
  validateRailAmountLimits,
} from "./transferHelpers.service.js";
import { generateTransferReference } from "../utils/generateReferenceCode.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const createTransferRequest = async ({
  body,
  idempotencyKeyHeader,
  user,
}) => {
  const {
    fromAccountId,
    toAccountId,
    beneficiaryId,
    paymentRail = "internal",
    transferScope,
    amount,
    remarks,
    externalRecipient,
  } = body;

  const payloadHash = computePayloadHash({
    fromAccountId: String(fromAccountId || ""),
    toAccountId: String(toAccountId || ""),
    beneficiaryId: String(beneficiaryId || ""),
    paymentRail: String(paymentRail || "internal"),
    amount: Number(amount) || 0,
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

    const existing = await Transfer.findOne({ idempotencyKey }).populate(
      TRANSFER_POPULATE
    );
    if (existing) {
      if (existing.initiatedBy?._id?.toString() !== user._id.toString()) {
        throw new LedgerError("Idempotency key is already in use", 409);
      }
      if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
        throw new LedgerError(
          "Idempotency key cannot be reused with different transfer details",
          409
        );
      }

      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Transfer request already exists",
        data: existing,
      };
    }
  }

  if (!fromAccountId || !mongoose.Types.ObjectId.isValid(fromAccountId)) {
    throw new LedgerError("Valid source account ID is required", 400);
  }

  if (!ALLOWED_RAILS.includes(paymentRail)) {
    throw new LedgerError(
      "Payment rail must be internal, neft, rtgs, imps, or upi",
      400
    );
  }

  let amountPaise;
  try {
    amountPaise = rupeesToPaise(amount);
  } catch (validationError) {
    throw new LedgerError(validationError.message, 400);
  }

  validateRailAmountLimits(paymentRail, amountPaise);

  const sourceAccount = await Account.findById(fromAccountId).populate(
    "customer",
    "homeBranch"
  );
  if (!sourceAccount) {
    throw new LedgerError("Source account not found", 404);
  }
  await assertAccountInUserBranch(user, sourceAccount);
  assertAccountAllowsOperation(sourceAccount, "debit");

  let resolvedBeneficiary = null;
  if (beneficiaryId) {
    if (!mongoose.Types.ObjectId.isValid(beneficiaryId)) {
      throw new LedgerError("Invalid beneficiary ID", 400);
    }

    resolvedBeneficiary = await Beneficiary.findOne({
      _id: beneficiaryId,
      status: "active",
    });

    if (!resolvedBeneficiary) {
      throw new LedgerError("Active beneficiary not found", 404);
    }

    const sourceCustomerId =
      sourceAccount.customer?._id?.toString() || sourceAccount.customer?.toString();
    if (
      sourceCustomerId &&
      resolvedBeneficiary.customer?.toString() !== sourceCustomerId
    ) {
      throw new LedgerError(
        "Selected beneficiary does not belong to the source account holder.",
        400
      );
    }

    if (resolvedBeneficiary.transferChannel !== paymentRail) {
      throw new LedgerError(
        "Selected beneficiary channel does not match payment rail",
        400
      );
    }
  }

  let resolvedToAccount = null;
  let resolvedScope = transferScope;
  let simulationNote = "";
  let recipientSnapshot = {};

  if (paymentRail === "internal") {
    ({ resolvedToAccount, resolvedScope } = await resolveInternalTransferDestination({
      sourceAccount,
      toAccountId,
      resolvedBeneficiary,
      transferScope,
    }));
  } else {
    ({ resolvedScope, simulationNote, recipientSnapshot } =
      resolveExternalTransferDetails({
        paymentRail,
        resolvedBeneficiary,
        externalRecipient,
      }));
  }

  const session = await mongoose.startSession();
  let createdTransferId = null;

  try {
    await session.withTransaction(async () => {
      await Account.updateOne(
        { _id: sourceAccount._id },
        { $inc: { balanceLockVersion: 1 } },
        { session }
      );

      const lockedSource = await Account.findById(sourceAccount._id).session(
        session
      );
      assertAccountAllowsOperation(lockedSource, "debit");

      await assertSufficientWithdrawableBalance({
        account: lockedSource,
        amountPaise,
        session,
      });

      await checkTransferLimits({
        fromAccountId: lockedSource._id,
        amountPaise,
        session,
      });

      const [created] = await Transfer.create(
        [
          {
            transferReference: generateTransferReference(),
            transferScope: resolvedScope,
            paymentRail,
            simulationNote,
            fromAccount: lockedSource._id,
            toAccount: resolvedToAccount,
            beneficiary: resolvedBeneficiary?._id || null,
            externalRecipient: recipientSnapshot,
            amount: paiseToRupees(amountPaise),
            amountPaise,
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
      createdTransferId = created._id;
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey && idempotencyKey) {
      const existing = await Transfer.findOne({ idempotencyKey }).populate(
        TRANSFER_POPULATE
      );
      if (
        existing &&
        existing.initiatedBy?._id?.toString() === user._id.toString()
      ) {
        return {
          statusCode: 200,
          idempotentReplay: true,
          message: "Transfer request already exists",
          data: existing,
        };
      }
      throw new LedgerError("Idempotency key is already in use", 409);
    }
    throw error;
  } finally {
    await session.endSession();
  }

  const populated = await populateTransferById(createdTransferId);
  return {
    statusCode: 201,
    idempotentReplay: false,
    message: "Transfer request created successfully",
    data: populated,
  };
};

export const listTransfersForUser = async ({ query, user }) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));

  const {
    status,
    paymentRail,
    transferScope,
    settlementStatus,
    reversalStatus,
    accountId,
    fromDate,
    toDate,
    search,
  } = query;
  const conditions = [];

  const branchFilter = await buildAccountBranchFilter(user, [
    "fromAccount",
    "toAccount",
  ]);
  if (Object.keys(branchFilter).length > 0) {
    conditions.push(branchFilter);
  }

  if (status) conditions.push({ status });
  if (paymentRail) conditions.push({ paymentRail });
  if (transferScope) conditions.push({ transferScope });
  if (settlementStatus) conditions.push({ settlementStatus });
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
    conditions.push({ $or: [{ fromAccount: accountId }, { toAccount: accountId }] });
  }

  if (search?.trim()) {
    const escaped = search
      .trim()
      .slice(0, 100)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = { $regex: escaped, $options: "i" };

    const matchedCustomers = await Customer.find({
      $or: [{ fullName: regex }, { customerCode: regex }],
    })
      .select("_id")
      .limit(30)
      .lean();

    const accQuery = matchedCustomers.length
      ? {
          $or: [
            { accountNumber: regex },
            { customer: { $in: matchedCustomers.map((c) => c._id) } },
          ],
        }
      : { accountNumber: regex };

    const matchedAccounts = await Account.find(accQuery)
      .select("_id")
      .limit(40)
      .lean();
    const matchedAccIds = matchedAccounts.map((a) => a._id);

    const orClauses = [
      { transferReference: regex },
      { receiptNumber: regex },
      { utrNumber: regex },
      { "externalRecipient.name": regex },
      { "externalRecipient.upiId": regex },
      { "externalRecipient.accountNumber": regex },
    ];
    if (matchedAccIds.length > 0) {
      orClauses.push(
        { fromAccount: { $in: matchedAccIds } },
        { toAccount: { $in: matchedAccIds } }
      );
    }

    conditions.push({ $or: orClauses });
  }

  const filter = conditions.length > 0 ? { $and: conditions } : {};
  const branchOnlyFilter = Object.keys(branchFilter).length > 0 ? branchFilter : {};
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [transfers, total, summaryAgg] = await Promise.all([
    Transfer.find(filter)
      .populate(TRANSFER_POPULATE)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Transfer.countDocuments(filter),
    Transfer.aggregate([
      { $match: branchOnlyFilter },
      {
        $group: {
          _id: null,
          pendingCount: {
            $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
          },
          queuedSettlementCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $ne: ["$paymentRail", "internal"] },
                    { $eq: ["$settlementStatus", "queued"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          queuedSettlementPaise: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "approved"] },
                    { $ne: ["$paymentRail", "internal"] },
                    { $eq: ["$settlementStatus", "queued"] },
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
          approvedTodayVolumePaise: {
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
    data: transfers,
    summary: {
      pendingCount: rawSummary.pendingCount || 0,
      queuedSettlementCount: rawSummary.queuedSettlementCount || 0,
      queuedSettlementAmount: (rawSummary.queuedSettlementPaise || 0) / 100,
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayVolume: (rawSummary.approvedTodayVolumePaise || 0) / 100,
    },
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const fetchTransferByIdForUser = async ({ id, user }) => {
  assertValidTransferId(id);

  const transfer = await populateTransferById(id);
  if (!transfer) {
    throw new LedgerError("Transfer not found", 404);
  }

  if (!canBypassBranchScope(user)) {
    const allowedIds = await getBranchScopedAccountIds(user);
    if (allowedIds !== null) {
      const allowedSet = new Set(allowedIds.map((aid) => String(aid)));
      const fromMatch =
        transfer.fromAccount &&
        allowedSet.has(String(transfer.fromAccount._id || transfer.fromAccount));
      const toMatch =
        transfer.toAccount &&
        allowedSet.has(String(transfer.toAccount._id || transfer.toAccount));
      if (!fromMatch && !toMatch) {
        throw new LedgerError(
          "Access denied: transfer belongs to a different branch.",
          403
        );
      }
    }
  }

  return transfer;
};
