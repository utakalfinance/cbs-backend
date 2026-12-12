import mongoose from "mongoose";
import Deposit from "../models/Deposit.js";
import Transaction from "../models/Transaction.js";
import { postChequeClearanceGLJournal } from "./gl.service.js";
import { assertAccountInUserBranch } from "./branchScope.service.js";
import {
  DEPOSIT_POPULATE,
  populateDepositById,
  postDepositContraTransaction,
} from "./depositHelpers.service.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import {
  assertValidObjectId,
  assertValidReasonText,
  getMakerCheckerPolicy,
} from "./makerChecker.service.js";
import {
  generateDepositReceiptNumber,
  generateReferenceCode,
} from "../utils/generateReferenceCode.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const approveDepositRequest = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid deposit ID");

  const session = await mongoose.startSession();
  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();

      const preCheck = await Deposit.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);
      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);

      const isCheque = preCheck.paymentMode === "cheque";
      const nextClearingStatus = isCheque ? "pending_clearing" : "not_applicable";
      const settlementGlCode =
        preCheck.paymentMode === "cash" ? "1001" : isCheque ? "1004" : "1002";

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          status: { $in: ["pending", "verified"] },
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            clearingStatus: nextClearingStatus,
            approvedBy: user._id,
            approvedAt: now,
            receiptNumber: generateDepositReceiptNumber(),
            transaction: txId,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }
        if (
          user.role !== "super_admin" &&
          existing.initiatedBy.toString() === user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own deposit", 403);
        }
        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Deposit has already been posted to the ledger",
            409
          );
        }
        throw new LedgerError("Deposit is no longer pending approval", 409);
      }

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            category: "deposit",
            channel:
              deposit.paymentMode === "transfer" && deposit.transferRail
                ? deposit.transferRail
                : deposit.paymentMode,
            settlementGlCode,
            utrNumber: deposit.utrReference || "",
            counterpartyLabel: isCheque
              ? `Cheque #${deposit.chequeNumber || "Clearing"} (GL 1004)`
              : deposit.paymentMode === "cash"
                ? "Cash Counter (GL 1001)"
                : `Inward ${(deposit.transferRail || deposit.paymentMode).toUpperCase()}${
                    deposit.remitterName ? ` — ${deposit.remitterName}` : ""
                  } (GL ${settlementGlCode})`.slice(0, 180),
            valueDate: isCheque ? null : now,
            fromAccount: null,
            toAccount: deposit.account,
            amount: deposit.amount,
            amountPaise: deposit.amountPaise,
            currency: deposit.currency,
            description:
              deposit.remarks ||
              `${deposit.paymentMode.toUpperCase()} deposit (${deposit.depositReference})`,
            status: "approved",
            initiatedBy: deposit.initiatedBy,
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

      approvedId = deposit._id;
    });

    return populateDepositById(approvedId);
  } finally {
    await session.endSession();
  }
};

export const rejectDepositRequest = async ({ id, rejectionReason, user }) => {
  assertValidObjectId(id, "Invalid deposit ID");
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection");

  const preCheck = await Deposit.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Deposit not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const { isSuperAdmin, enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const deposit = await Deposit.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ["pending", "verified"] },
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
  ).populate(DEPOSIT_POPULATE);

  if (!deposit) {
    const existing = await Deposit.findById(id);
    if (!existing) {
      throw new LedgerError("Deposit not found", 404);
    }
    if (
      !isSuperAdmin &&
      existing.initiatedBy.toString() === user._id.toString()
    ) {
      throw new LedgerError("You cannot reject your own deposit", 403);
    }
    throw new LedgerError("Deposit is no longer pending approval", 409);
  }

  return deposit;
};

export const requestDepositReversal = async ({ id, reversalReason, user }) => {
  assertValidObjectId(id, "Invalid deposit ID");
  const cleanReason = assertValidReasonText(reversalReason, "Reversal");

  const preCheck = await Deposit.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Deposit not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const deposit = await Deposit.findOneAndUpdate(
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
  ).populate(DEPOSIT_POPULATE);

  if (!deposit) {
    const existing = await Deposit.findById(id);
    if (!existing) {
      throw new LedgerError("Deposit not found", 404);
    }
    if (existing.reversalStatus === "pending") {
      throw new LedgerError(
        "A reversal request is already pending checker approval",
        409
      );
    }
    if (existing.status === "reversed" || existing.reversalTransaction) {
      throw new LedgerError("Deposit has already been reversed", 409);
    }
    throw new LedgerError("Only approved deposits can be requested for reversal", 409);
  }

  return deposit;
};

export const approveDepositReversalRequest = async ({ id, user }) => {
  assertValidObjectId(id, "Invalid deposit ID");

  const session = await mongoose.startSession();
  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Deposit.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);

      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);
      const wasUnclearedCheque =
        preCheck.paymentMode === "cheque" &&
        preCheck.clearingStatus === "pending_clearing";
      const reversalGlCode =
        preCheck.paymentMode === "cash"
          ? "1001"
          : wasUnclearedCheque
            ? "1004"
            : "1002";

      const deposit = await Deposit.findOneAndUpdate(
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
            ...(wasUnclearedCheque ? { clearingStatus: "not_applicable" } : {}),
            reversedBy: user._id,
            reversedAt: now,
            reversalTransaction: reversalTxId,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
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
          throw new LedgerError("Deposit has already been reversed", 409);
        }
        throw new LedgerError(
          "No pending reversal request found for this deposit",
          409
        );
      }

      await postDepositContraTransaction({
        deposit,
        reversalTxId,
        channel: deposit.paymentMode,
        settlementGlCode: reversalGlCode,
        counterpartyLabel: `Deposit Reversal (GL ${reversalGlCode})`,
        description: `Reversal of deposit ${deposit.depositReference}: ${deposit.reversalReason}`,
        initiatedBy: deposit.reversalRequestedBy || user._id,
        approvedBy: user._id,
        skipMinBalance: wasUnclearedCheque,
        now,
        session,
      });

      reversedId = deposit._id;
    });

    return populateDepositById(reversedId);
  } finally {
    await session.endSession();
  }
};

export const rejectDepositReversalRequest = async ({
  id,
  rejectionReason,
  user,
}) => {
  assertValidObjectId(id, "Invalid deposit ID");
  const cleanReason = assertValidReasonText(rejectionReason, "Rejection", {
    enforceMaxLength: false,
  });

  const preCheck = await Deposit.findById(id).select("account").lean();
  if (!preCheck) {
    throw new LedgerError("Deposit not found", 404);
  }
  await assertAccountInUserBranch(user, preCheck.account);

  const { enforceMakerChecker } = await getMakerCheckerPolicy(user);

  const deposit = await Deposit.findOneAndUpdate(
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
  ).populate(DEPOSIT_POPULATE);

  if (!deposit) {
    const existing = await Deposit.findById(id);
    if (!existing) {
      throw new LedgerError("Deposit not found", 404);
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

  return deposit;
};

export const clearChequeDepositRequest = async ({
  id,
  rawClearingRef,
  user,
}) => {
  assertValidObjectId(id, "Invalid deposit ID");

  const clearingReference =
    typeof rawClearingRef === "string" && rawClearingRef.trim()
      ? rawClearingRef.trim().slice(0, 64)
      : generateReferenceCode("CLR", 2);

  const session = await mongoose.startSession();
  try {
    let clearedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const preCheck = await Deposit.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          paymentMode: "cheque",
          status: "approved",
          clearingStatus: "pending_clearing",
        },
        {
          $set: {
            clearingStatus: "cleared",
            clearingReference,
            clearedBy: user._id,
            clearedAt: now,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }
        if (existing.paymentMode !== "cheque") {
          throw new LedgerError(
            "Only cheque deposits require clearing settlement",
            400
          );
        }
        if (existing.clearingStatus === "cleared") {
          throw new LedgerError("Cheque deposit is already cleared", 409);
        }
        throw new LedgerError(
          "Only approved cheques pending clearing can be cleared",
          409
        );
      }

      if (deposit.transaction) {
        await Transaction.findByIdAndUpdate(
          deposit.transaction,
          { $set: { valueDate: now, utrNumber: clearingReference } },
          { session }
        );
      }

      await postChequeClearanceGLJournal({
        deposit,
        clearingReference,
        postedBy: user._id,
        session,
      });

      clearedId = deposit._id;
    });

    return populateDepositById(clearedId);
  } finally {
    await session.endSession();
  }
};

export const bounceChequeDepositRequest = async ({
  id,
  bounceReason,
  bounceCharge,
  user,
}) => {
  assertValidObjectId(id, "Invalid deposit ID");
  const cleanReason = assertValidReasonText(bounceReason, "Bounce");

  let bounceChargePaise = 0;
  if (
    bounceCharge !== undefined &&
    bounceCharge !== null &&
    String(bounceCharge).trim() !== "" &&
    Number(bounceCharge) !== 0
  ) {
    try {
      bounceChargePaise = rupeesToPaise(bounceCharge);
    } catch (validationError) {
      throw new LedgerError(validationError.message, 400);
    }
  }

  const session = await mongoose.startSession();
  try {
    let bouncedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Deposit.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(user, preCheck.account, session);

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          paymentMode: "cheque",
          status: "approved",
          clearingStatus: "pending_clearing",
          reversalTransaction: null,
        },
        {
          $set: {
            status: "bounced",
            clearingStatus: "bounced",
            bouncedBy: user._id,
            bouncedAt: now,
            bounceReason: cleanReason,
            bounceChargePaise,
            reversalTransaction: reversalTxId,
          },
        },
        { new: true, runValidators: true, session }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }
        if (existing.paymentMode !== "cheque") {
          throw new LedgerError("Only cheque deposits can be bounced", 400);
        }
        if (existing.clearingStatus === "bounced" || existing.status === "bounced") {
          throw new LedgerError("Cheque deposit is already marked bounced", 409);
        }
        throw new LedgerError(
          "Only approved cheques pending clearing can be marked bounced",
          409
        );
      }

      await postDepositContraTransaction({
        deposit,
        reversalTxId,
        channel: "cheque",
        settlementGlCode: "1004",
        counterpartyLabel: `Cheque Bounce #${deposit.chequeNumber || ""} (GL 1004)`,
        description: `Cheque bounced (${deposit.depositReference}, #${deposit.chequeNumber}): ${cleanReason}`.slice(
          0,
          250
        ),
        initiatedBy: user._id,
        approvedBy: user._id,
        skipMinBalance: true,
        now,
        session,
      });

      if (bounceChargePaise > 0) {
        const [feeTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType: "withdrawal",
              category: "fee_charge",
              channel: "system",
              settlementGlCode: "4001",
              counterpartyLabel: "Bank Fee Income (GL 4001)",
              valueDate: now,
              fromAccount: deposit.account,
              toAccount: null,
              amount: paiseToRupees(bounceChargePaise),
              amountPaise: bounceChargePaise,
              currency: deposit.currency,
              description: `Cheque bounce fee (${deposit.depositReference}, #${deposit.chequeNumber})`.slice(
                0,
                250
              ),
              status: "approved",
              initiatedBy: user._id,
              approvedBy: user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await postTransactionToLedger({
          transaction: feeTx,
          postedBy: user._id,
          skipMinBalance: true,
          session,
        });
      }

      bouncedId = deposit._id;
    });

    const data = await populateDepositById(bouncedId);
    return { bounceChargePaise, data };
  } finally {
    await session.endSession();
  }
};
