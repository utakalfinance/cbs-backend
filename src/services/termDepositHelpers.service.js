import mongoose from "mongoose";
import Account, { buildStructuredAccountNumber } from "../models/Account.js";
import Customer from "../models/Customer.js";
import GLAccount from "../models/GLAccount.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "./gl.service.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const FD_POPULATE = [
  { path: "customer", select: "customerCode fullName phone" },
  { path: "account", select: "accountNumber accountType status currency nominee" },
  { path: "createdBy", select: "name employeeId" },
  { path: "closedBy", select: "name employeeId" },
  { path: "renewedFrom", select: "fdNumber" },
  { path: "renewedTo", select: "fdNumber" },
];

export const RD_POPULATE = [
  { path: "customer", select: "customerCode fullName phone" },
  { path: "account", select: "accountNumber accountType status currency nominee" },
  { path: "createdBy", select: "name employeeId" },
  { path: "closedBy", select: "name employeeId" },
];

export const parseRupeesToPaise = (amount) => {
  try {
    return rupeesToPaise(amount);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

export const runInSession = async (work) => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session));
  } finally {
    await session.endSession();
  }
};

/**
 * Verifies that a customer exists, is active, has paid membership, and is KYC-verified.
 */
export const assertEligibleTermDepositCustomer = async (customerId, session) => {
  assertValidObjectId(customerId, "Valid customer ID is required");

  const customer = await Customer.findOne({
    _id: customerId,
    status: "active",
  }).session(session);

  if (!customer) {
    throw new LedgerError("Active customer not found", 404);
  }

  if (customer.membershipStatus !== "active") {
    throw new LedgerError(
      "Active paid membership (₹200) is required before opening a term deposit",
      400
    );
  }

  if (customer.kycStatus !== "verified") {
    throw new LedgerError(
      "Customer KYC must be verified before opening a term deposit",
      400
    );
  }

  return customer;
};

/**
 * Opens an active fixed_deposit or recurring_deposit Account inside a session.
 */
export const openTermDepositAccount = async ({
  customerId,
  branch = null,
  accountType,
  accountMode = "single",
  nominee,
  statusReason = "Opened via Term Deposits",
  userId,
  now = new Date(),
  session,
}) => {
  const [account] = await Account.create(
    [
      {
        accountNumber: buildStructuredAccountNumber({ accountType }),
        customer: customerId,
        branch: branch || null,
        accountType,
        accountMode,
        status: "active",
        openedAt: now,
        approvedBy: userId,
        approvedAt: now,
        statusReason,
        ...(nominee ? { nominee } : {}),
        createdBy: userId,
      },
    ],
    { session }
  );

  return account;
};

/**
 * Creates an approved Transaction and posts its double-entry ledger/GL records.
 */
export const createAndPostTermDepositTx = async ({
  transactionType,
  fromAccount = null,
  toAccount = null,
  amountPaise,
  currency = "INR",
  description,
  userId,
  now = new Date(),
  session,
}) => {
  const [tx] = await Transaction.create(
    [
      {
        referenceNumber: generateTransactionReference(),
        transactionType,
        fromAccount,
        toAccount,
        amount: paiseToRupees(amountPaise),
        amountPaise,
        currency,
        description,
        status: "approved",
        initiatedBy: userId,
        approvedBy: userId,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await postTransactionToLedger({
    transaction: tx,
    postedBy: userId,
    session,
  });

  return tx;
};

/**
 * Credits accrued interest to a term deposit account and posts
 * Debit 5001 (Interest Expense) / Credit 2002 or 2003 (FD/RD Liability) to GL.
 */
export const postInterestAccrual = async ({
  account,
  interestPaise,
  description,
  postedBy,
  session,
}) => {
  if (interestPaise <= 0) return null;

  const now = new Date();
  const [tx] = await Transaction.create(
    [
      {
        referenceNumber: generateTransactionReference(),
        transactionType: "deposit",
        fromAccount: null,
        toAccount: account._id,
        amount: paiseToRupees(interestPaise),
        amountPaise: interestPaise,
        currency: account.currency || "INR",
        description,
        status: "approved",
        initiatedBy: postedBy,
        approvedBy: postedBy,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await LedgerEntry.create(
    [
      {
        transaction: tx._id,
        account: account._id,
        entryType: "credit",
        amountPaise: interestPaise,
        currency: account.currency || "INR",
        postedBy,
        postedAt: now,
      },
    ],
    { session }
  );

  const liabilityCode = account.accountType === "fixed_deposit" ? "2002" : "2003";
  const glDocs = await GLAccount.find({
    accountCode: { $in: ["5001", liabilityCode] },
    status: "active",
  }).session(session);

  if (glDocs.length === 2) {
    const expenseAcc = glDocs.find((g) => g.accountCode === "5001");
    const liabAcc = glDocs.find((g) => g.accountCode === liabilityCode);
    await postJournalEntry({
      narration: description,
      lines: [
        {
          glAccount: expenseAcc._id,
          entryType: "debit",
          amountPaise: interestPaise,
          description,
        },
        {
          glAccount: liabAcc._id,
          entryType: "credit",
          amountPaise: interestPaise,
          description,
        },
      ],
      postedBy,
      sourceModule: "deposit",
      referenceId: tx._id,
      referenceNumber: tx.referenceNumber,
      session,
    });
  }

  return tx;
};

/**
 * Shared paginated query helper for Fixed Deposits and Recurring Deposits.
 */
export const listTermDeposits = async ({
  Model,
  populate,
  numberField,
  query,
}) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));
  const { status, customerId, search } = query;
  const filter = {};

  if (status) filter.status = status;
  if (customerId) {
    assertValidObjectId(customerId, "Invalid customer ID");
    filter.customer = customerId;
  }

  if (search?.trim()) {
    const escaped = search
      .trim()
      .slice(0, 100)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { [numberField]: { $regex: escaped, $options: "i" } },
      { receiptNumber: { $regex: escaped, $options: "i" } },
    ];
  }

  const [items, total] = await Promise.all([
    Model.find(filter)
      .populate(populate)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Model.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

/**
 * Loads an active FD/RD record and verifies its linked Account is active.
 */
export const findActiveTermDepositAndAccount = async ({
  Model,
  id,
  notFoundMessage,
  inactiveMessage,
  linkedAccountInactiveMessage,
  session,
}) => {
  const deposit = await Model.findOne({ _id: id, status: "active" }).session(
    session
  );

  if (!deposit) {
    const existing = await Model.findById(id).session(session);
    if (!existing) throw new LedgerError(notFoundMessage, 404);
    throw new LedgerError(inactiveMessage, 409);
  }

  const account = await Account.findById(deposit.account).session(session);
  if (!account || account.status !== "active") {
    throw new LedgerError(linkedAccountInactiveMessage, 400);
  }

  return { deposit, account };
};
