import mongoose from "mongoose";
import Account from "../models/Account.js";
import LedgerEntry from "../models/LedgerEntry.js";
import { LedgerError } from "../utils/LedgerError.js";
import { rupeesToPaise } from "../utils/money.js";
import { postCustomerTransactionGLJournal } from "./gl.service.js";
import {
  assertAccountAllowsOperation,
  assertSufficientWithdrawableBalance,
} from "./ledgerGuards.service.js";
import { scheduleTransactionAlertEmails } from "./transactionNotification.service.js";

const resolveAmountPaise = (transaction) => {
  if (
    transaction.amountPaise !== undefined &&
    transaction.amountPaise !== null
  ) {
    if (!Number.isSafeInteger(transaction.amountPaise) || transaction.amountPaise < 1) {
      throw new LedgerError("Transaction amount in paise is invalid", 400);
    }
    return transaction.amountPaise;
  }

  try {
    return rupeesToPaise(transaction.amount);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

const loadOperableAccount = async (accountId, direction, session) => {
  const account = await Account.findById(accountId).session(session);
  assertAccountAllowsOperation(account, direction);
  return account;
};

const buildEntriesForTransaction = async ({
  transaction,
  amountPaise,
  postedBy,
  postedAt,
  skipMinBalance,
  session,
}) => {
  const base = {
    transaction: transaction._id,
    amountPaise,
    currency: transaction.currency || "INR",
    postedBy,
    postedAt,
  };

  if (transaction.transactionType === "deposit") {
    if (!transaction.toAccount || transaction.fromAccount) {
      throw new LedgerError(
        "Deposit requires only a valid receiving account",
        400
      );
    }

    const toAccountDoc = await loadOperableAccount(
      transaction.toAccount,
      "credit",
      session
    );

    return {
      entriesToCreate: [
        { ...base, account: transaction.toAccount, entryType: "credit" },
      ],
      fromAccountDoc: null,
      toAccountDoc,
    };
  }

  if (transaction.transactionType === "withdrawal") {
    if (!transaction.fromAccount || transaction.toAccount) {
      throw new LedgerError(
        "Withdrawal requires only a valid source account",
        400
      );
    }

    await Account.updateOne(
      { _id: transaction.fromAccount },
      { $inc: { balanceLockVersion: 1 } },
      { session }
    );

    const fromAccountDoc = await loadOperableAccount(
      transaction.fromAccount,
      "debit",
      session
    );

    await assertSufficientWithdrawableBalance({
      account: fromAccountDoc,
      amountPaise,
      skipMinBalance,
      excludeTransactionId: transaction._id,
      session,
    });

    return {
      entriesToCreate: [
        { ...base, account: transaction.fromAccount, entryType: "debit" },
      ],
      fromAccountDoc,
      toAccountDoc: null,
    };
  }

  if (transaction.transactionType === "transfer") {
    if (!transaction.fromAccount || !transaction.toAccount) {
      throw new LedgerError(
        "Transfer requires valid source and destination accounts",
        400
      );
    }

    if (transaction.fromAccount.toString() === transaction.toAccount.toString()) {
      throw new LedgerError(
        "Source and destination accounts cannot be the same",
        400
      );
    }

    await Account.updateOne(
      { _id: transaction.fromAccount },
      { $inc: { balanceLockVersion: 1 } },
      { session }
    );

    const fromAccountDoc = await loadOperableAccount(
      transaction.fromAccount,
      "debit",
      session
    );
    const toAccountDoc = await loadOperableAccount(
      transaction.toAccount,
      "credit",
      session
    );

    await assertSufficientWithdrawableBalance({
      account: fromAccountDoc,
      amountPaise,
      skipMinBalance,
      excludeTransactionId: transaction._id,
      session,
    });

    return {
      entriesToCreate: [
        { ...base, account: transaction.fromAccount, entryType: "debit" },
        { ...base, account: transaction.toAccount, entryType: "credit" },
      ],
      fromAccountDoc,
      toAccountDoc,
    };
  }

  throw new LedgerError("Unsupported transaction type", 400);
};

/**
 * Atomically posts ledger entries for a transaction inside a MongoDB transaction.
 * If an external session is provided, the caller owns the transaction boundary.
 */
export const postTransactionToLedger = async ({
  transaction,
  postedBy,
  session: externalSession = null,
  skipMinBalance = false,
}) => {
  if (!transaction?._id) {
    throw new LedgerError("Valid transaction is required", 400);
  }
  if (transaction.status !== "approved") {
    throw new LedgerError(
      "Only approved transactions can be posted to the ledger",
      409
    );
  }
  if (!mongoose.Types.ObjectId.isValid(postedBy)) {
    throw new LedgerError("Valid posting user is required", 400);
  }

  const amountPaise = resolveAmountPaise(transaction);
  const postedAt = new Date();

  const executePosting = async (session) => {
    const alreadyPosted = await LedgerEntry.exists({
      transaction: transaction._id,
    }).session(session);

    if (alreadyPosted) {
      throw new LedgerError(
        "Transaction has already been posted to the ledger",
        409
      );
    }

    const { entriesToCreate, fromAccountDoc, toAccountDoc } =
      await buildEntriesForTransaction({
        transaction,
        amountPaise,
        postedBy,
        postedAt,
        skipMinBalance,
        session,
      });

    try {
      const createdEntries = await LedgerEntry.create(entriesToCreate, {
        session,
        ordered: true,
      });

      await postCustomerTransactionGLJournal({
        transaction,
        fromAccountDoc,
        toAccountDoc,
        postedBy,
        session,
      });

      const touchedAccountIds = [
        ...(fromAccountDoc ? [fromAccountDoc._id] : []),
        ...(toAccountDoc ? [toAccountDoc._id] : []),
      ];
      if (touchedAccountIds.length > 0) {
        await Account.updateMany(
          { _id: { $in: touchedAccountIds } },
          { $set: { lastCustomerTransactionAt: postedAt } },
          { session }
        );
      }

      return createdEntries;
    } catch (err) {
      if (err?.code === 11000) {
        throw new LedgerError(
          "Transaction has already been posted to the ledger",
          409
        );
      }
      throw err;
    }
  };

  if (externalSession) {
    const createdEntries = await executePosting(externalSession);
    scheduleTransactionAlertEmails(transaction._id, externalSession);
    return createdEntries;
  }

  const session = await mongoose.startSession();
  try {
    let createdEntries = [];
    await session.withTransaction(async () => {
      createdEntries = await executePosting(session);
    });
    scheduleTransactionAlertEmails(transaction._id);
    return createdEntries;
  } finally {
    await session.endSession();
  }
};
