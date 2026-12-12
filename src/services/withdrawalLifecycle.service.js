import mongoose from "mongoose";
import Transaction from "../models/Transaction.js";
import Withdrawal from "../models/Withdrawal.js";
import { assertAccountInUserBranch } from "./branchScope.service.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import {
  assertValidObjectId,
  assertValidReasonText,
  getMakerCheckerPolicy,
} from "./makerChecker.service.js";
import {
  checkWithdrawalLimits,
  populateWithdrawalById,
  WITHDRAWAL_POPULATE,
} from "./withdrawalHelpers.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { generateWithdrawalReceiptNumber } from "../utils/generateReferenceCode.js";

export const approveWithdrawalRequest = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid withdrawal ID");

  const session = await mongoose.startSession();
  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();

      const preCheck = await Withdrawal.findById(id)
        .select("account")
        .session(session);
      if (!preCheck) {
        throw new LedgerError("Withdrawal not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);
      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);

      const withdrawal = await Withdrawal.findOneAndUpdate(
        {
          _id: id,
          status: "pending",
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            approvedBy: user._id,
            approvedAt: now,
            receiptNumber: generateWithdrawalReceiptNumber(),
            transaction: txId,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!withdrawal) {
        const existing = await Withdrawal.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Withdrawal not found", 404);
        }
        if (
          user.role !== "super_admin" &&
          existing.initiatedBy.toString() === user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own withdrawal", 403);
        }
        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Withdrawal has already been posted to the ledger",
            409
          );
        }
        throw new LedgerError("Withdrawal is no longer pending", 409);
      }

      await checkWithdrawalLimits({
        accountId: withdrawal.account,
        amountPaise: withdrawal.amountPaise,
        excludeWithdrawalId: withdrawal._id,
        session,
      });

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            category: "withdrawal",
            channel:
              withdrawal.withdrawalMode === "transfer" && withdrawal.transferRail
                ? withdrawal.transferRail
                : withdrawal.withdrawalMode,
            settlementGlCode: withdrawal.withdrawalMode === "cash" ? "1001" : "1002",
            utrNumber: withdrawal.payoutReference || "",
            counterpartyLabel:
              withdrawal.withdrawalMode === "cash"
                ? "Cash Counter (GL 1001)"
                : withdrawal.withdrawalMode === "cheque"
                  ? `Cheque #${withdrawal.chequeNumber || "Counter"} Payout (GL 1002)`
                  : `${(withdrawal.transferRail || "Payout").toUpperCase()}${
                      withdrawal.beneficiaryBank
                        ? ` — ${withdrawal.beneficiaryBank}`
                        : ""
                    } (GL 1002)`.slice(0, 180),
            valueDate: now,
            fromAccount: withdrawal.account,
            toAccount: null,
            amount: withdrawal.amount,
            amountPaise: withdrawal.amountPaise,
            currency: withdrawal.currency,
            description:
              withdrawal.remarks ||
              `${withdrawal.withdrawalMode.toUpperCase()} withdrawal (${withdrawal.withdrawalReference})`,
            status: "approved",
            initiatedBy: withdrawal.initiatedBy,
            approvedBy: user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction,
        postedBy: user._id,
        session,
      });

      approvedId = withdrawal._id;
    });

    return populateWithdrawalById(approvedId);
  } finally {
    await session.endSession();
  }
};

export const rejectWithdrawalRequest = async ({ id, rejectionReason, user }) => {
  assertValidObjectId(id, "Invalid withdrawal ID");
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection");

  const preCheck = await Withdrawal.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Withdrawal not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const { isSuperAdmin, enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const withdrawal = await Withdrawal.findOneAndUpdate(
    {
      _id: id,
      status: "pending",
      ...(enforceMakerChecker ? { initiatedBy: { $ne: user._id } } : {}),
    },
    {
      $set: {
        status: "rejected",
        rejectedBy: user._id,
        rejectedAt: new Date(),
        rejectionReason: cleanReason,
      },
    },
    { new: true, runValidators: true }
  ).populate(WITHDRAWAL_POPULATE);

  if (!withdrawal) {
    const existing = await Withdrawal.findById(id);
    if (!existing) {
      throw new LedgerError("Withdrawal not found", 404);
    }
    if (
      !isSuperAdmin &&
      existing.initiatedBy.toString() === user._id.toString()
    ) {
      throw new LedgerError("You cannot reject your own withdrawal", 403);
    }
    throw new LedgerError("Withdrawal is no longer pending", 409);
  }

  return withdrawal;
};

export const cancelWithdrawalRequest = async ({
  id,
  cancellationReason = "Cancelled by initiator",
  user,
}) => {
  assertValidObjectId(id, "Invalid withdrawal ID");
  const cleanReason = assertValidReasonText(cancellationReason, "Cancellation");

  const withdrawal = await Withdrawal.findOneAndUpdate(
    {
      _id: id,
      status: "pending",
      initiatedBy: user._id,
    },
    {
      $set: {
        status: "cancelled",
        cancelledBy: user._id,
        cancelledAt: new Date(),
        cancellationReason: cleanReason,
      },
    },
    { new: true, runValidators: true }
  ).populate(WITHDRAWAL_POPULATE);

  if (!withdrawal) {
    const existing = await Withdrawal.findById(id);
    if (!existing) {
      throw new LedgerError("Withdrawal not found", 404);
    }
    if (existing.initiatedBy.toString() !== user._id.toString()) {
      throw new LedgerError(
        "Only the initiating user can cancel this pending withdrawal",
        403
      );
    }
    throw new LedgerError("Withdrawal is no longer pending", 409);
  }

  return withdrawal;
};

export const requestWithdrawalReversal = async ({ id, reversalReason, user }) => {
  assertValidObjectId(id, "Invalid withdrawal ID");
  const cleanReason = assertValidReasonText(reversalReason, "Reversal");

  const preCheck = await Withdrawal.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Withdrawal not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const withdrawal = await Withdrawal.findOneAndUpdate(
    {
      _id: id,
      status: "approved",
      ledgerPosted: true,
      reversalTransaction: null,
      reversalStatus: { $in: ["none", "rejected", null] },
    },
    {
      $set: {
        reversalStatus: "pending",
        reversalRequestedBy: user._id,
        reversalRequestedAt: new Date(),
        reversalReason: cleanReason,
        reversalRejectionReason: "",
      },
    },
    { new: true, runValidators: true }
  ).populate(WITHDRAWAL_POPULATE);

  if (!withdrawal) {
    const existing = await Withdrawal.findById(id);
    if (!existing) {
      throw new LedgerError("Withdrawal not found", 404);
    }
    if (existing.reversalStatus === "pending") {
      throw new LedgerError(
        "A reversal request is already pending checker approval",
        409
      );
    }
    if (existing.status === "reversed" || existing.reversalTransaction) {
      throw new LedgerError("Withdrawal has already been reversed", 409);
    }
    throw new LedgerError(
      "Only approved withdrawals can be requested for reversal",
      409
    );
  }

  return withdrawal;
};

export const approveWithdrawalReversalRequest = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid withdrawal ID");

  const session = await mongoose.startSession();
  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Withdrawal.findById(id)
        .select("account")
        .session(session);
      if (!preCheck) {
        throw new LedgerError("Withdrawal not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);

      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);

      const withdrawal = await Withdrawal.findOneAndUpdate(
        {
          _id: id,
          status: "approved",
          ledgerPosted: true,
          reversalStatus: "pending",
          reversalTransaction: null,
          ...(enforceMakerChecker
            ? { reversalRequestedBy: { $ne: user._id } }
            : {}),
        },
        {
          $set: {
            status: "reversed",
            reversalStatus: "approved",
            reversedBy: user._id,
            reversedAt: now,
            reversalTransaction: reversalTxId,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!withdrawal) {
        const existing = await Withdrawal.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Withdrawal not found", 404);
        }
        if (
          enforceMakerChecker &&
          existing.reversalRequestedBy?.toString() === user._id.toString()
        ) {
          throw new LedgerError(
            "You cannot approve a reversal request you initiated",
            403
          );
        }
        if (existing.status === "reversed" || existing.reversalTransaction) {
          throw new LedgerError("Withdrawal has already been reversed", 409);
        }
        throw new LedgerError(
          "No pending reversal request found for this withdrawal",
          409
        );
      }

      const reversalGlCode = withdrawal.withdrawalMode === "cash" ? "1001" : "1002";
      const [reversalTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            category: "reversal",
            channel: withdrawal.withdrawalMode,
            settlementGlCode: reversalGlCode,
            counterpartyLabel: `Withdrawal Reversal (GL ${reversalGlCode})`,
            valueDate: now,
            fromAccount: null,
            toAccount: withdrawal.account,
            amount: withdrawal.amount,
            amountPaise: withdrawal.amountPaise,
            currency: withdrawal.currency,
            description: `Reversal of withdrawal ${withdrawal.withdrawalReference}: ${withdrawal.reversalReason}`,
            status: "approved",
            initiatedBy: withdrawal.reversalRequestedBy || user._id,
            approvedBy: user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: reversalTx,
        postedBy: user._id,
        session,
      });

      if (withdrawal.transaction) {
        await Transaction.findByIdAndUpdate(
          withdrawal.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      reversedId = withdrawal._id;
    });

    return populateWithdrawalById(reversedId);
  } finally {
    await session.endSession();
  }
};

export const rejectWithdrawalReversalRequest = async ({
  id,
  rejectionReason,
  user,
}) => {
  assertValidObjectId(id, "Invalid withdrawal ID");
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection", {
    enforceMaxLength: false,
  });

  const preCheck = await Withdrawal.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Withdrawal not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const { enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const withdrawal = await Withdrawal.findOneAndUpdate(
    {
      _id: id,
      status: "approved",
      reversalStatus: "pending",
      ...(enforceMakerChecker
        ? { reversalRequestedBy: { $ne: user._id } }
        : {}),
    },
    {
      $set: {
        reversalStatus: "rejected",
        reversalRejectionReason: cleanReason,
      },
    },
    { new: true, runValidators: true }
  ).populate(WITHDRAWAL_POPULATE);

  if (!withdrawal) {
    const existing = await Withdrawal.findById(id);
    if (!existing) {
      throw new LedgerError("Withdrawal not found", 404);
    }
    if (
      enforceMakerChecker &&
      existing.reversalRequestedBy?.toString() === user._id.toString()
    ) {
      throw new LedgerError(
        "You cannot reject a reversal request you initiated",
        403
      );
    }
    throw new LedgerError("No pending reversal request found", 409);
  }

  return withdrawal;
};
