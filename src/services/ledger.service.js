import mongoose from "mongoose";
import Account from "../models/Account.js";
import Deposit from "../models/Deposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import SavingsProduct from "../models/SavingsProduct.js";
import SystemSetting from "../models/SystemSetting.js";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import Withdrawal from "../models/Withdrawal.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";
import { postCustomerTransactionGLJournal } from "./gl.service.js";

export class LedgerError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "LedgerError";
    this.statusCode = statusCode;
  }
}

const formatInr = (paise = 0) =>
  `₹${paiseToRupees(Math.max(0, paise)).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

/**
 * Verifies whether an account permits a credit or debit operation given its status and freezeType.
 */
export const assertAccountAllowsOperation = (account, direction = "debit") => {
  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  const status = account.status;
  if (status === "active" || status === "inactive") {
    return;
  }

  if (status === "dormant") {
    if (direction === "credit") {
      return;
    }
    throw new LedgerError(
      "Account is dormant/inoperative. Please reactivate with KYC verification before debiting.",
      400
    );
  }

  if (status === "frozen") {
    const freezeType = account.freezeType || "total_freeze";
    if (freezeType === "debit_freeze") {
      if (direction === "credit") return;
      throw new LedgerError(
        "Account is under Debit Freeze (Post No Debits).",
        400
      );
    }
    if (freezeType === "credit_freeze") {
      if (direction === "debit") return;
      throw new LedgerError(
        "Account is under Credit Freeze (Post No Credits).",
        400
      );
    }
    throw new LedgerError(
      "Account is under Total Freeze. Transactions are blocked.",
      400
    );
  }

  throw new LedgerError(
    `Transactions are not allowed on ${status} accounts`,
    400
  );
};

export const getMinimumSavingsBalancePaise = async (session = null) => {
  const query = SystemSetting.findOne({ configKey: "DEFAULT" })
    .select("limits.minimumSavingsBalancePaise")
    .lean();
  if (session) {
    query.session(session);
  }
  const settings = await query;
  const val = settings?.limits?.minimumSavingsBalancePaise;
  return Number.isSafeInteger(val) && val >= 0 ? val : 0;
};

/**
 * Calculates an account's current balance in integer paise from posted ledger entries.
 */
export const getAccountBalancePaise = async (accountId, session = null) => {
  if (!mongoose.Types.ObjectId.isValid(accountId)) {
    throw new LedgerError("Invalid account ID", 400);
  }

  const pipeline = [
    {
      $match: {
        account: new mongoose.Types.ObjectId(accountId),
      },
    },
    {
      $group: {
        _id: "$account",
        balancePaise: {
          $sum: {
            $cond: [
              { $eq: ["$entryType", "credit"] },
              "$amountPaise",
              { $multiply: ["$amountPaise", -1] },
            ],
          },
        },
      },
    },
  ];

  const aggregation = LedgerEntry.aggregate(pipeline);
  if (session) {
    aggregation.session(session);
  }

  const [result] = await aggregation;
  return result ? result.balancePaise : 0;
};

/**
 * Batch-calculates balances in integer paise for a list of accounts from posted ledger entries.
 */
export const getAccountBalancesPaise = async (accountIds, session = null) => {
  const balances = new Map();
  if (!Array.isArray(accountIds) || accountIds.length === 0) {
    return balances;
  }

  const objectIds = [];
  for (const id of accountIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new LedgerError("Invalid account ID", 400);
    }
    const key = id.toString();
    if (!balances.has(key)) {
      balances.set(key, 0);
      objectIds.push(new mongoose.Types.ObjectId(key));
    }
  }

  const pipeline = [
    {
      $match: {
        account: { $in: objectIds },
      },
    },
    {
      $group: {
        _id: "$account",
        balancePaise: {
          $sum: {
            $cond: [
              { $eq: ["$entryType", "credit"] },
              "$amountPaise",
              { $multiply: ["$amountPaise", -1] },
            ],
          },
        },
      },
    },
  ];

  const aggregation = LedgerEntry.aggregate(pipeline);
  if (session) {
    aggregation.session(session);
  }

  const results = await aggregation;
  for (const row of results) {
    balances.set(row._id.toString(), row.balancePaise);
  }

  return balances;
};

/**
 * Computes full balance breakdown (ledger, pending debit holds, lien, minimum balance, available/withdrawable) for one account.
 */
export const getAccountBalanceBreakdownPaise = async (
  accountOrId,
  {
    excludeWithdrawalId = null,
    excludeTransferId = null,
    excludeTransactionId = null,
    session = null,
  } = {}
) => {
  let account = accountOrId;
  if (!accountOrId || typeof accountOrId === "string" || accountOrId instanceof mongoose.Types.ObjectId) {
    const q = Account.findById(accountOrId).populate(
      "savingsProduct",
      "minimumBalancePaise"
    );
    if (session) q.session(session);
    account = await q.lean();
  } else if (
    ["savings", "current"].includes(account.accountType) &&
    account.savingsProduct &&
    typeof account.savingsProduct !== "object"
  ) {
    const q = Account.findById(account._id).populate(
      "savingsProduct",
      "minimumBalancePaise"
    );
    if (session) q.session(session);
    account = await q.lean();
  }

  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  const accObjectId = new mongoose.Types.ObjectId(account._id);

  const wdMatch = { account: accObjectId, status: "pending" };
  if (excludeWithdrawalId && mongoose.Types.ObjectId.isValid(excludeWithdrawalId)) {
    wdMatch._id = { $ne: new mongoose.Types.ObjectId(excludeWithdrawalId) };
  }

  const trfMatch = { fromAccount: accObjectId, status: "pending" };
  if (excludeTransferId && mongoose.Types.ObjectId.isValid(excludeTransferId)) {
    trfMatch._id = { $ne: new mongoose.Types.ObjectId(excludeTransferId) };
  }

  const txMatch = {
    fromAccount: accObjectId,
    status: "pending",
    transactionType: { $in: ["withdrawal", "transfer"] },
  };
  if (excludeTransactionId && mongoose.Types.ObjectId.isValid(excludeTransactionId)) {
    txMatch._id = { $ne: new mongoose.Types.ObjectId(excludeTransactionId) };
  }

  const wdAgg = Withdrawal.aggregate([
    { $match: wdMatch },
    { $group: { _id: null, total: { $sum: "$amountPaise" } } },
  ]);
  const trfAgg = Transfer.aggregate([
    { $match: trfMatch },
    { $group: { _id: null, total: { $sum: "$amountPaise" } } },
  ]);
  const txAgg = Transaction.aggregate([
    { $match: txMatch },
    { $group: { _id: null, total: { $sum: "$amountPaise" } } },
  ]);
  const chqAgg = Deposit.aggregate([
    {
      $match: {
        account: accObjectId,
        paymentMode: "cheque",
        status: "approved",
        clearingStatus: "pending_clearing",
      },
    },
    { $group: { _id: null, total: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    wdAgg.session(session);
    trfAgg.session(session);
    txAgg.session(session);
    chqAgg.session(session);
  }

  const hasProductMin =
    ["savings", "current"].includes(account.accountType) &&
    Number.isInteger(account.savingsProduct?.minimumBalancePaise);

  const [ledgerBalancePaise, wdRes, trfRes, txRes, chqRes, systemMinSavingsPaise] =
    await Promise.all([
      getAccountBalancePaise(accObjectId, session),
      wdAgg,
      trfAgg,
      txAgg,
      chqAgg,
      account.accountType === "savings" && !hasProductMin
        ? getMinimumSavingsBalancePaise(session)
        : Promise.resolve(0),
    ]);

  const pendingHoldPaise =
    (wdRes[0]?.total || 0) +
    (trfRes[0]?.total || 0) +
    (txRes[0]?.total || 0);
  const unclearedChequePaise = chqRes[0]?.total || 0;
  const lienAmountPaise = Number.isInteger(account.lienAmountPaise)
    ? account.lienAmountPaise
    : 0;
  const minimumBalancePaise = hasProductMin
    ? account.savingsProduct.minimumBalancePaise
    : account.accountType === "savings"
      ? systemMinSavingsPaise
      : 0;

  const availableBalancePaise = Math.max(
    0,
    ledgerBalancePaise - pendingHoldPaise - unclearedChequePaise - lienAmountPaise
  );
  const withdrawableBalancePaise = Math.max(
    0,
    ledgerBalancePaise -
      pendingHoldPaise -
      unclearedChequePaise -
      lienAmountPaise -
      minimumBalancePaise
  );

  return {
    ledgerBalancePaise,
    pendingHoldPaise,
    unclearedChequePaise,
    lienAmountPaise,
    minimumBalancePaise,
    availableBalancePaise,
    withdrawableBalancePaise,
  };
};

/**
 * Batch-computes balance breakdowns for account list views.
 */
export const getAccountBalanceBreakdownsBatch = async (
  accounts,
  session = null
) => {
  const resultMap = new Map();
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return resultMap;
  }

  const objectIds = accounts.map((a) => new mongoose.Types.ObjectId(a._id));

  const wdAgg = Withdrawal.aggregate([
    { $match: { account: { $in: objectIds }, status: "pending" } },
    { $group: { _id: "$account", total: { $sum: "$amountPaise" } } },
  ]);
  const trfAgg = Transfer.aggregate([
    { $match: { fromAccount: { $in: objectIds }, status: "pending" } },
    { $group: { _id: "$fromAccount", total: { $sum: "$amountPaise" } } },
  ]);
  const txAgg = Transaction.aggregate([
    {
      $match: {
        fromAccount: { $in: objectIds },
        status: "pending",
        transactionType: { $in: ["withdrawal", "transfer"] },
      },
    },
    { $group: { _id: "$fromAccount", total: { $sum: "$amountPaise" } } },
  ]);
  const chqAgg = Deposit.aggregate([
    {
      $match: {
        account: { $in: objectIds },
        paymentMode: "cheque",
        status: "approved",
        clearingStatus: "pending_clearing",
      },
    },
    { $group: { _id: "$account", total: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    wdAgg.session(session);
    trfAgg.session(session);
    txAgg.session(session);
    chqAgg.session(session);
  }

  const unpopulatedProductIds = [];
  for (const acc of accounts) {
    if (
      ["savings", "current"].includes(acc.accountType) &&
      acc.savingsProduct &&
      typeof acc.savingsProduct !== "object"
    ) {
      unpopulatedProductIds.push(acc.savingsProduct);
    }
  }

  const productQuery = unpopulatedProductIds.length
    ? SavingsProduct.find({ _id: { $in: unpopulatedProductIds } })
        .select("minimumBalancePaise")
        .lean()
    : Promise.resolve([]);
  if (session && unpopulatedProductIds.length) {
    productQuery.session(session);
  }

  const [balancesMap, wdRows, trfRows, txRows, chqRows, minSavingsPaise, productDocs] =
    await Promise.all([
      getAccountBalancesPaise(objectIds, session),
      wdAgg,
      trfAgg,
      txAgg,
      chqAgg,
      getMinimumSavingsBalancePaise(session),
      productQuery,
    ]);

  const productMinMap = new Map(
    productDocs.map((p) => [p._id.toString(), p.minimumBalancePaise])
  );

  const pendingMap = new Map();
  for (const rows of [wdRows, trfRows, txRows]) {
    for (const row of rows) {
      const key = row._id.toString();
      pendingMap.set(key, (pendingMap.get(key) || 0) + (row.total || 0));
    }
  }

  const unclearedMap = new Map(
    chqRows.map((row) => [row._id.toString(), row.total || 0])
  );

  for (const acc of accounts) {
    const key = acc._id.toString();
    const ledgerBalancePaise = balancesMap.get(key) ?? 0;
    const pendingHoldPaise = pendingMap.get(key) ?? 0;
    const unclearedChequePaise = unclearedMap.get(key) ?? 0;
    const lienAmountPaise = Number.isInteger(acc.lienAmountPaise)
      ? acc.lienAmountPaise
      : 0;

    let minimumBalancePaise = 0;
    if (["savings", "current"].includes(acc.accountType)) {
      if (Number.isInteger(acc.savingsProduct?.minimumBalancePaise)) {
        minimumBalancePaise = acc.savingsProduct.minimumBalancePaise;
      } else if (acc.savingsProduct && productMinMap.has(acc.savingsProduct.toString())) {
        minimumBalancePaise = productMinMap.get(acc.savingsProduct.toString());
      } else if (acc.accountType === "savings") {
        minimumBalancePaise = minSavingsPaise;
      }
    }
    const availableBalancePaise = Math.max(
      0,
      ledgerBalancePaise - pendingHoldPaise - unclearedChequePaise - lienAmountPaise
    );
    const withdrawableBalancePaise = Math.max(
      0,
      ledgerBalancePaise -
        pendingHoldPaise -
        unclearedChequePaise -
        lienAmountPaise -
        minimumBalancePaise
    );

    resultMap.set(key, {
      ledgerBalancePaise,
      pendingHoldPaise,
      unclearedChequePaise,
      lienAmountPaise,
      minimumBalancePaise,
      availableBalancePaise,
      withdrawableBalancePaise,
    });
  }

  return resultMap;
};

/**
 * Ensures an account has sufficient withdrawable balance after pending holds, liens, and minimum balance.
 */
export const assertSufficientWithdrawableBalance = async ({
  account,
  amountPaise,
  skipMinBalance = false,
  excludeWithdrawalId = null,
  excludeTransferId = null,
  excludeTransactionId = null,
  session = null,
}) => {
  const breakdown = await getAccountBalanceBreakdownPaise(account, {
    excludeWithdrawalId,
    excludeTransferId,
    excludeTransactionId,
    session,
  });

  if (breakdown.availableBalancePaise < amountPaise) {
    const holdSuffix =
      breakdown.unclearedChequePaise > 0
        ? "after holds, uncleared cheques, and liens"
        : "after holds and liens";
    throw new LedgerError(
      `Insufficient available balance (${formatInr(breakdown.availableBalancePaise)} available ${holdSuffix})`,
      400
    );
  }

  if (
    !skipMinBalance &&
    ["savings", "current"].includes(account.accountType) &&
    breakdown.minimumBalancePaise > 0 &&
    breakdown.withdrawableBalancePaise < amountPaise
  ) {
    throw new LedgerError(
      `Minimum balance of ${formatInr(breakdown.minimumBalancePaise)} must be maintained (${formatInr(breakdown.withdrawableBalancePaise)} withdrawable)`,
      400
    );
  }

  return breakdown;
};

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
    return executePosting(externalSession);
  }

  const session = await mongoose.startSession();
  try {
    let createdEntries = [];
    await session.withTransaction(async () => {
      createdEntries = await executePosting(session);
    });
    return createdEntries;
  } finally {
    await session.endSession();
  }
};
