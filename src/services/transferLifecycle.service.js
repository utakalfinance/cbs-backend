import mongoose from "mongoose";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import { postExternalTransferSettlementGLJournal } from "./gl.service.js";
import {
  assertAccountInUserBranch,
  getEffectiveSystemLimits,
} from "./branchScope.service.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import {
  assertValidReasonText,
  assertValidTransferId,
  checkTransferLimits,
  generateUtrNumber,
  populateTransferById,
  postReversalContraEntry,
  TRANSFER_POPULATE,
} from "./transferHelpers.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { generateTransferReceiptNumber } from "../utils/generateReferenceCode.js";

const getMakerCheckerPolicy = async (user, session = null) => {
  const isSuperAdmin = user.role === "super_admin";
  const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
  return {
    isSuperAdmin,
    enforceMakerChecker: !isSuperAdmin && makerCheckerMandatory,
  };
};

export const approveTransferRequest = async ({ id, user }) => {
  assertValidTransferId(id);

  const session = await mongoose.startSession();
  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.fromAccount, session);
      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);

      const isInternalPre = preCheck.paymentRail === "internal";
      const utrNumber = isInternalPre ? "" : generateUtrNumber();

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          status: "pending",
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            settlementStatus: isInternalPre ? "not_applicable" : "queued",
            utrNumber,
            approvedBy: user._id,
            approvedAt: now,
            receiptNumber: generateTransferReceiptNumber(),
            transaction: txId,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!transfer) {
        const existing = await Transfer.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Transfer not found", 404);
        }
        if (
          user.role !== "super_admin" &&
          existing.initiatedBy.toString() === user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own transfer", 403);
        }
        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Transfer has already been posted to the ledger",
            409
          );
        }
        throw new LedgerError("Transfer is no longer pending", 409);
      }

      await checkTransferLimits({
        fromAccountId: transfer.fromAccount,
        amountPaise: transfer.amountPaise,
        excludeTransferId: transfer._id,
        session,
      });

      const isInternal = transfer.paymentRail === "internal";
      const externalPartyName =
        transfer.externalRecipient?.name ||
        transfer.externalRecipient?.upiId ||
        transfer.externalRecipient?.accountNumber ||
        "External Payee";

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: isInternal ? "transfer" : "withdrawal",
            category: "transfer",
            channel: isInternal ? "internal" : transfer.paymentRail,
            settlementGlCode: isInternal ? "" : "2004",
            counterpartyLabel: isInternal
              ? ""
              : `Outward ${transfer.paymentRail.toUpperCase()} — ${externalPartyName} (GL 2004)`.slice(
                  0,
                  180
                ),
            utrNumber: transfer.utrNumber || "",
            valueDate: now,
            fromAccount: transfer.fromAccount,
            toAccount: isInternal ? transfer.toAccount : null,
            amount: transfer.amount,
            amountPaise: transfer.amountPaise,
            currency: transfer.currency,
            description:
              transfer.remarks ||
              `${transfer.paymentRail.toUpperCase()} transfer (${transfer.transferReference})`,
            status: "approved",
            initiatedBy: transfer.initiatedBy,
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

      approvedId = transfer._id;
    });

    return populateTransferById(approvedId);
  } catch (error) {
    if (error instanceof LedgerError && error.statusCode === 400) {
      const failedTransfer = await Transfer.findOneAndUpdate(
        { _id: id, status: "pending", ledgerPosted: { $ne: true } },
        { $set: { status: "failed", failureReason: error.message } },
        { new: true }
      ).populate(TRANSFER_POPULATE);

      error.extra = { data: failedTransfer || undefined };
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

export const rejectTransferRequest = async ({ id, rejectionReason, user }) => {
  assertValidTransferId(id);
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection");

  const preCheck = await Transfer.findById(id).select("fromAccount").lean();
  if (!preCheck) {
    throw new LedgerError("Transfer not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.fromAccount);

  const { isSuperAdmin, enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const transfer = await Transfer.findOneAndUpdate(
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
  ).populate(TRANSFER_POPULATE);

  if (!transfer) {
    const existing = await Transfer.findById(id);
    if (!existing) {
      throw new LedgerError("Transfer not found", 404);
    }
    if (
      !isSuperAdmin &&
      existing.initiatedBy.toString() === user._id.toString()
    ) {
      throw new LedgerError("You cannot reject your own transfer", 403);
    }
    throw new LedgerError("Transfer is no longer pending", 409);
  }

  return transfer;
};

export const cancelTransferRequest = async ({
  id,
  cancellationReason = "Cancelled by initiator",
  user,
}) => {
  assertValidTransferId(id);
  const cleanReason = assertValidReasonText(cancellationReason, "Cancellation", {
    enforceMaxLength: false,
  });

  const transfer = await Transfer.findOneAndUpdate(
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
  ).populate(TRANSFER_POPULATE);

  if (!transfer) {
    const existing = await Transfer.findById(id);
    if (!existing) {
      throw new LedgerError("Transfer not found", 404);
    }
    if (existing.initiatedBy.toString() !== user._id.toString()) {
      throw new LedgerError(
        "Only the initiating user can cancel this pending transfer",
        403
      );
    }
    throw new LedgerError("Transfer is no longer pending", 409);
  }

  return transfer;
};

export const requestTransferReversal = async ({ id, reversalReason, user }) => {
  assertValidTransferId(id);
  const cleanReason = assertValidReasonText(reversalReason, "Reversal");

  const preCheck = await Transfer.findById(id).select("fromAccount").lean();
  if (!preCheck) {
    throw new LedgerError("Transfer not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.fromAccount);

  const transfer = await Transfer.findOneAndUpdate(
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
  ).populate(TRANSFER_POPULATE);

  if (!transfer) {
    const existing = await Transfer.findById(id);
    if (!existing) {
      throw new LedgerError("Transfer not found", 404);
    }
    if (existing.reversalStatus === "pending") {
      throw new LedgerError(
        "A reversal request is already pending checker approval",
        409
      );
    }
    if (existing.status === "reversed" || existing.reversalTransaction) {
      throw new LedgerError("Transfer has already been reversed", 409);
    }
    throw new LedgerError("Only approved transfers can be requested for reversal", 409);
  }

  return transfer;
};

export const approveTransferReversalRequest = async ({ id, user }) => {
  assertValidTransferId(id);

  const session = await mongoose.startSession();
  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.fromAccount, session);

      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);
      const isInternalPre = preCheck.paymentRail === "internal";
      const wasSettled = preCheck.settlementStatus === "settled";

      const transfer = await Transfer.findOneAndUpdate(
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
            ...(!isInternalPre ? { settlementStatus: "returned" } : {}),
            reversedBy: user._id,
            reversedAt: now,
            reversalTransaction: reversalTxId,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!transfer) {
        const existing = await Transfer.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Transfer not found", 404);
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
          throw new LedgerError("Transfer has already been reversed", 409);
        }
        throw new LedgerError(
          "No pending reversal request found for this transfer",
          409
        );
      }

      const isInternal = transfer.paymentRail === "internal";
      const glCode = isInternal ? "" : wasSettled ? "1002" : "2004";

      await postReversalContraEntry({
        transfer,
        reversalTxId,
        isInternal,
        glCode,
        counterpartyLabel: isInternal
          ? ""
          : `${transfer.paymentRail.toUpperCase()} Reversal (GL ${glCode})`,
        description: `Reversal/refund of transfer ${transfer.transferReference}: ${transfer.reversalReason}`,
        initiatedBy: transfer.reversalRequestedBy || user._id,
        approvedBy: user._id,
        now,
        session,
      });

      reversedId = transfer._id;
    });

    return populateTransferById(reversedId);
  } finally {
    await session.endSession();
  }
};

export const rejectTransferReversalRequest = async ({
  id,
  rejectionReason,
  user,
}) => {
  assertValidTransferId(id);
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection", {
    enforceMaxLength: false,
  });

  const preCheck = await Transfer.findById(id).select("fromAccount").lean();
  if (!preCheck) {
    throw new LedgerError("Transfer not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.fromAccount);

  const { enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const transfer = await Transfer.findOneAndUpdate(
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
  ).populate(TRANSFER_POPULATE);

  if (!transfer) {
    const existing = await Transfer.findById(id);
    if (!existing) {
      throw new LedgerError("Transfer not found", 404);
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

  return transfer;
};

export const settleExternalTransferRequest = async ({
  id,
  rawUtr,
  user,
}) => {
  assertValidTransferId(id);

  const session = await mongoose.startSession();
  try {
    let settledId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const existingPre = await Transfer.findById(id).session(session);
      if (!existingPre) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(user, existingPre.fromAccount, session);

      const finalUtr =
        typeof rawUtr === "string" && rawUtr.trim()
          ? rawUtr.trim().slice(0, 64)
          : existingPre.utrNumber || generateUtrNumber();

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          paymentRail: { $ne: "internal" },
          status: "approved",
          settlementStatus: "queued",
        },
        {
          $set: {
            settlementStatus: "settled",
            utrNumber: finalUtr,
            settledBy: user._id,
            settledAt: now,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!transfer) {
        if (existingPre.paymentRail === "internal") {
          throw new LedgerError(
            "Internal transfers settle immediately and do not require clearing",
            400
          );
        }
        if (existingPre.settlementStatus === "settled") {
          throw new LedgerError("Transfer is already settled", 409);
        }
        throw new LedgerError(
          "Only approved external transfers queued for clearing can be settled",
          409
        );
      }

      if (transfer.transaction) {
        await Transaction.findByIdAndUpdate(
          transfer.transaction,
          { $set: { utrNumber: finalUtr, valueDate: now } },
          { session }
        );
      }

      await postExternalTransferSettlementGLJournal({
        transfer,
        utrNumber: finalUtr,
        postedBy: user._id,
        session,
      });

      settledId = transfer._id;
    });

    return populateTransferById(settledId);
  } finally {
    await session.endSession();
  }
};

export const returnExternalTransferRequest = async ({
  id,
  returnReason,
  user,
}) => {
  assertValidTransferId(id);
  const cleanReason = assertValidReasonText(returnReason, "Return");

  const session = await mongoose.startSession();
  try {
    let returnedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.fromAccount, session);

      const wasSettled = preCheck.settlementStatus === "settled";

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          paymentRail: { $ne: "internal" },
          status: "approved",
          settlementStatus: { $in: ["queued", "settled"] },
          reversalTransaction: null,
        },
        {
          $set: {
            status: "reversed",
            settlementStatus: "returned",
            returnedBy: user._id,
            returnedAt: now,
            returnReason: cleanReason,
            reversedBy: user._id,
            reversedAt: now,
            reversalReason: `Rail return: ${cleanReason}`.slice(0, 500),
            reversalTransaction: reversalTxId,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!transfer) {
        if (preCheck.paymentRail === "internal") {
          throw new LedgerError(
            "Only external payment rails can be marked returned",
            400
          );
        }
        if (
          preCheck.settlementStatus === "returned" ||
          preCheck.reversalTransaction
        ) {
          throw new LedgerError(
            "Transfer has already been returned/refunded",
            409
          );
        }
        throw new LedgerError(
          "Only approved external transfers can be marked returned",
          409
        );
      }

      const returnGlCode = wasSettled ? "1002" : "2004";
      await postReversalContraEntry({
        transfer,
        reversalTxId,
        isInternal: false,
        glCode: returnGlCode,
        counterpartyLabel: `${transfer.paymentRail.toUpperCase()} Return Refund (GL ${returnGlCode})`,
        description: `${transfer.paymentRail.toUpperCase()} return refund (${transfer.transferReference}): ${cleanReason}`.slice(
          0,
          250
        ),
        initiatedBy: user._id,
        approvedBy: user._id,
        now,
        session,
      });

      returnedId = transfer._id;
    });

    return populateTransferById(returnedId);
  } finally {
    await session.endSession();
  }
};
