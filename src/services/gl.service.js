import crypto from "crypto";
import mongoose from "mongoose";
import GLAccount from "../models/GLAccount.js";
import JournalEntry from "../models/JournalEntry.js";
import { LedgerError } from "./ledger.service.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const DEFAULT_COA = [
  {
    accountCode: "1001",
    accountName: "Cash Account",
    category: "assets",
    normalBalance: "debit",
    description: "Vault and teller cash in hand",
    isSystem: true,
  },
  {
    accountCode: "1002",
    accountName: "Bank Settlement Account",
    category: "assets",
    normalBalance: "debit",
    description: "Inter-bank clearing and settlement account",
    isSystem: true,
  },
  {
    accountCode: "1003",
    accountName: "Loans Receivable",
    category: "assets",
    normalBalance: "debit",
    description: "Outstanding principal on disbursed customer loans",
    isSystem: true,
  },
  {
    accountCode: "1004",
    accountName: "Cheque Clearing Receivable",
    category: "assets",
    normalBalance: "debit",
    description: "Inward deposited cheques awaiting bank clearing settlement",
    isSystem: true,
  },
  {
    accountCode: "2001",
    accountName: "Customer Savings Liability",
    category: "liabilities",
    normalBalance: "credit",
    description: "Customer savings deposit balances held by the bank",
    isSystem: true,
  },
  {
    accountCode: "2002",
    accountName: "Customer Fixed Deposit Liability",
    category: "liabilities",
    normalBalance: "credit",
    description: "Customer fixed deposit principal balances",
    isSystem: true,
  },
  {
    accountCode: "2003",
    accountName: "Customer Recurring Deposit Liability",
    category: "liabilities",
    normalBalance: "credit",
    description: "Customer recurring deposit balances",
    isSystem: true,
  },
  {
    accountCode: "2004",
    accountName: "Outward Clearing & Settlement Payable",
    category: "liabilities",
    normalBalance: "credit",
    description: "Approved outward NEFT/RTGS/IMPS/UPI payments awaiting settlement",
    isSystem: true,
  },
  {
    accountCode: "2005",
    accountName: "Customer Current Deposit Liability",
    category: "liabilities",
    normalBalance: "credit",
    description: "Customer current account deposit balances held by the bank",
    isSystem: true,
  },
  {
    accountCode: "2006",
    accountName: "Agent Commission Payable",
    category: "liabilities",
    normalBalance: "credit",
    description: "Accrued field associate commissions awaiting payout",
    isSystem: true,
  },
  {
    accountCode: "3001",
    accountName: "Share Capital",
    category: "equity",
    normalBalance: "credit",
    description: "Member and institutional equity capital",
    isSystem: true,
  },
  {
    accountCode: "4001",
    accountName: "Service Charge Income",
    category: "income",
    normalBalance: "credit",
    description: "Banking fees and service charges",
    isSystem: true,
  },
  {
    accountCode: "4002",
    accountName: "Loan Interest Income",
    category: "income",
    normalBalance: "credit",
    description: "Interest earned on loan repayments",
    isSystem: true,
  },
  {
    accountCode: "4003",
    accountName: "Loan Fee & Penalty Income",
    category: "income",
    normalBalance: "credit",
    description: "Processing fees and late-payment penalties on loans",
    isSystem: true,
  },
  {
    accountCode: "5001",
    accountName: "Interest Expense",
    category: "expenses",
    normalBalance: "debit",
    description: "Interest paid on customer deposits",
    isSystem: true,
  },
  {
    accountCode: "5002",
    accountName: "Agent Commission Expense",
    category: "expenses",
    normalBalance: "debit",
    description: "Commissions paid or accrued to associate collection agents",
    isSystem: true,
  },
];

const LIABILITY_CODE_BY_ACCOUNT_TYPE = {
  savings: "2001",
  current: "2005",
  fixed_deposit: "2002",
  recurring_deposit: "2003",
};

const generateJournalNumber = () => {
  const timestamp = Date.now().toString();
  const random = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `JRN${timestamp}${random}`;
};

/**
 * Ensures the standard bank Chart of Accounts exists (idempotent).
 */
export const ensureDefaultChartOfAccounts = async (userId) => {
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new LedgerError("Valid user ID is required to seed GL accounts", 400);
  }

  const created = [];
  for (const item of DEFAULT_COA) {
    const existing = await GLAccount.findOne({ accountCode: item.accountCode });
    if (!existing) {
      const doc = await GLAccount.create({
        ...item,
        createdBy: userId,
      });
      created.push(doc);
    }
  }

  const accounts = await GLAccount.find().sort({ accountCode: 1 });
  return { createdCount: created.length, accounts };
};

/**
 * Atomically posts a balanced double-entry journal entry (Total Debits === Total Credits).
 */
export const postJournalEntry = async ({
  narration,
  lines,
  postedBy,
  sourceModule = "manual",
  referenceId = null,
  referenceNumber = "",
  entryDate = new Date(),
  idempotencyKey = undefined,
  session: externalSession = null,
}) => {
  if (typeof narration !== "string" || !narration.trim()) {
    throw new LedgerError("Journal narration is required", 400);
  }

  if (!Array.isArray(lines) || lines.length < 2) {
    throw new LedgerError(
      "A journal entry must include at least two lines",
      400
    );
  }

  if (!mongoose.Types.ObjectId.isValid(postedBy)) {
    throw new LedgerError("Valid posting user is required", 400);
  }

  const normalizedLines = [];
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;
  const glIds = new Set();

  for (const line of lines) {
    if (!line?.glAccount || !mongoose.Types.ObjectId.isValid(line.glAccount)) {
      throw new LedgerError("Every journal line requires a valid GL account", 400);
    }

    if (!["debit", "credit"].includes(line.entryType)) {
      throw new LedgerError(
        "Journal line entryType must be debit or credit",
        400
      );
    }

    let amountPaise;
    if (line.amountPaise !== undefined && line.amountPaise !== null) {
      if (!Number.isSafeInteger(line.amountPaise) || line.amountPaise < 1) {
        throw new LedgerError(
          "Journal line amountPaise must be a positive integer",
          400
        );
      }
      amountPaise = line.amountPaise;
    } else {
      try {
        amountPaise = rupeesToPaise(line.amount);
      } catch (err) {
        throw new LedgerError(err.message, 400);
      }
    }

    glIds.add(line.glAccount.toString());
    if (line.entryType === "debit") {
      totalDebitPaise += amountPaise;
    } else {
      totalCreditPaise += amountPaise;
    }

    normalizedLines.push({
      glAccount: line.glAccount,
      entryType: line.entryType,
      amountPaise,
      description: line.description?.trim() || "",
    });
  }

  if (totalDebitPaise <= 0 || totalDebitPaise !== totalCreditPaise) {
    throw new LedgerError(
      "Journal entry is unbalanced: Total Debits must equal Total Credits",
      400
    );
  }

  const execute = async (session) => {
    const glAccounts = await GLAccount.find({
      _id: { $in: Array.from(glIds) },
    }).session(session);

    if (glAccounts.length !== glIds.size) {
      throw new LedgerError("One or more GL accounts were not found", 404);
    }

    const inactive = glAccounts.find((a) => a.status !== "active");
    if (inactive) {
      throw new LedgerError(
        `GL account ${inactive.accountCode} (${inactive.accountName}) is inactive`,
        400
      );
    }

    const [created] = await JournalEntry.create(
      [
        {
          journalNumber: generateJournalNumber(),
          entryDate,
          sourceModule,
          referenceId,
          referenceNumber,
          narration: narration.trim(),
          lines: normalizedLines,
          totalDebitPaise,
          totalCreditPaise,
          status: "posted",
          postedBy,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
      ],
      { session }
    );

    return created;
  };

  if (externalSession) {
    return execute(externalSession);
  }

  const session = await mongoose.startSession();
  try {
    let createdEntry = null;
    await session.withTransaction(async () => {
      createdEntry = await execute(session);
    });
    return createdEntry;
  } finally {
    await session.endSession();
  }
};

/**
 * Atomically reverses a posted journal entry with swapped debit/credit contra lines.
 */
export const reverseJournalEntry = async ({
  journalId,
  reversedBy,
  reversalReason,
}) => {
  if (!mongoose.Types.ObjectId.isValid(journalId)) {
    throw new LedgerError("Invalid journal ID", 400);
  }

  if (typeof reversalReason !== "string" || !reversalReason.trim()) {
    throw new LedgerError("Reversal reason is required", 400);
  }

  const session = await mongoose.startSession();

  try {
    let reversalDoc = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalId = new mongoose.Types.ObjectId();

      const original = await JournalEntry.findOneAndUpdate(
        {
          _id: journalId,
          status: "posted",
          reversalJournal: null,
        },
        {
          $set: {
            status: "reversed",
            reversedBy,
            reversedAt: now,
            reversalReason: reversalReason.trim(),
            reversalJournal: reversalId,
          },
        },
        { new: true, session }
      );

      if (!original) {
        const existing = await JournalEntry.findById(journalId).session(session);
        if (!existing) {
          throw new LedgerError("Journal entry not found", 404);
        }
        throw new LedgerError("Journal entry has already been reversed", 409);
      }

      const contraLines = original.lines.map((line) => ({
        glAccount: line.glAccount,
        entryType: line.entryType === "debit" ? "credit" : "debit",
        amountPaise: line.amountPaise,
        description: `Reversal: ${line.description || original.narration}`.slice(
          0,
          200
        ),
      }));

      const [created] = await JournalEntry.create(
        [
          {
            _id: reversalId,
            journalNumber: generateJournalNumber(),
            entryDate: now,
            sourceModule: "reversal",
            referenceId: original._id,
            referenceNumber: original.journalNumber,
            narration: `Reversal of ${original.journalNumber}: ${reversalReason.trim()}`.slice(
              0,
              300
            ),
            lines: contraLines,
            totalDebitPaise: original.totalCreditPaise,
            totalCreditPaise: original.totalDebitPaise,
            status: "posted",
            postedBy: reversedBy,
          },
        ],
        { session }
      );

      reversalDoc = created;
    });

    return reversalDoc;
  } finally {
    await session.endSession();
  }
};

const DEFAULT_COA_BY_CODE = new Map(
  DEFAULT_COA.map((item) => [item.accountCode, item])
);

export const ensureGLAccountsByCodes = async (codes, userId, session = null) => {
  const uniqueCodes = Array.from(new Set(codes));
  const query = GLAccount.find({ accountCode: { $in: uniqueCodes } });
  if (session) query.session(session);
  const existingDocs = await query;

  const byCode = new Map(existingDocs.map((doc) => [doc.accountCode, doc]));

  for (const code of uniqueCodes) {
    let doc = byCode.get(code);
    if (!doc) {
      const def = DEFAULT_COA_BY_CODE.get(code);
      if (!def) {
        throw new LedgerError(`Required GL account ${code} is not configured`, 500);
      }
      const [created] = await GLAccount.create(
        [{ ...def, createdBy: userId }],
        session ? { session } : {}
      );
      doc = created;
      byCode.set(code, doc);
    }

    if (doc.status !== "active") {
      throw new LedgerError(
        `Required GL account ${doc.accountCode} (${doc.accountName}) is inactive`,
        400
      );
    }
  }

  return new Map(
    Array.from(byCode.entries()).map(([code, doc]) => [code, doc._id])
  );
};

const resolveContraGLCode = (transaction) => {
  if (transaction.settlementGlCode) {
    return transaction.settlementGlCode;
  }

  const channel = transaction.channel || "system";

  if (transaction.transactionType === "deposit") {
    if (channel === "cheque") return "1004";
    if (channel === "transfer" || channel === "internal") return "1002";
    if (["neft", "rtgs", "imps", "upi"].includes(channel)) return "2004";
    return "1001";
  }

  if (transaction.transactionType === "withdrawal") {
    if (["cheque", "transfer", "internal"].includes(channel)) return "1002";
    if (["neft", "rtgs", "imps", "upi"].includes(channel)) return "2004";
    return "1001";
  }

  return "1001";
};

/**
 * Automatically posts a balanced GL journal entry for customer ledger transactions
 * using channel-accurate cash, clearing, settlement, and liability accounts.
 */
export const postCustomerTransactionGLJournal = async ({
  transaction,
  fromAccountDoc,
  toAccountDoc,
  postedBy,
  session,
}) => {
  const neededCodes = new Set();
  if (fromAccountDoc) {
    neededCodes.add(
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001"
    );
  }
  if (toAccountDoc) {
    neededCodes.add(
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001"
    );
  }

  const contraCode =
    transaction.transactionType === "transfer"
      ? null
      : resolveContraGLCode(transaction);
  if (contraCode) {
    neededCodes.add(contraCode);
  }

  const byCode = await ensureGLAccountsByCodes(
    Array.from(neededCodes),
    postedBy,
    session
  );

  const amountPaise = transaction.amountPaise;
  const channelLabel = (transaction.channel || "system").toUpperCase();
  let lines = [];

  if (transaction.transactionType === "deposit" && toAccountDoc) {
    const liabCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(contraCode),
        entryType: "debit",
        amountPaise,
        description: `${channelLabel} receipt for ${toAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(liabCode),
        entryType: "credit",
        amountPaise,
        description: `Customer deposit ${toAccountDoc.accountNumber}`,
      },
    ];
  } else if (transaction.transactionType === "withdrawal" && fromAccountDoc) {
    const liabCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(liabCode),
        entryType: "debit",
        amountPaise,
        description: `Customer debit ${fromAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(contraCode),
        entryType: "credit",
        amountPaise,
        description: `${channelLabel} payout/clearing for ${fromAccountDoc.accountNumber}`,
      },
    ];
  } else if (
    transaction.transactionType === "transfer" &&
    fromAccountDoc &&
    toAccountDoc
  ) {
    const fromCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001";
    const toCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(fromCode),
        entryType: "debit",
        amountPaise,
        description: `Transfer out from ${fromAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(toCode),
        entryType: "credit",
        amountPaise,
        description: `Transfer in to ${toAccountDoc.accountNumber}`,
      },
    ];
  } else {
    throw new LedgerError(
      "Unable to determine GL journal lines for customer transaction",
      400
    );
  }

  return postJournalEntry({
    narration:
      transaction.description ||
      `${transaction.transactionType.toUpperCase()} (${transaction.referenceNumber})`,
    lines,
    postedBy,
    sourceModule: transaction.transactionType,
    referenceId: transaction._id,
    referenceNumber: transaction.referenceNumber,
    session,
  });
};

/**
 * Posts clearing settlement GL journal when a deposited cheque clears:
 * Debit 1002 (Bank Settlement Account) / Credit 1004 (Cheque Clearing Receivable).
 */
export const postChequeClearanceGLJournal = async ({
  deposit,
  clearingReference = "",
  postedBy,
  session,
}) => {
  const byCode = await ensureGLAccountsByCodes(["1002", "1004"], postedBy, session);
  const amountPaise = deposit.amountPaise;

  return postJournalEntry({
    narration: `Cheque cleared (${deposit.depositReference}${clearingReference ? ` • ${clearingReference}` : ""})`,
    lines: [
      {
        glAccount: byCode.get("1002"),
        entryType: "debit",
        amountPaise,
        description: `Bank settlement for cheque #${deposit.chequeNumber}`,
      },
      {
        glAccount: byCode.get("1004"),
        entryType: "credit",
        amountPaise,
        description: `Clear cheque receivable (${deposit.depositReference})`,
      },
    ],
    postedBy,
    sourceModule: "clearing",
    referenceId: deposit._id,
    referenceNumber: deposit.depositReference,
    session,
  });
};

/**
 * Posts settlement GL journal when a queued outward payment rail settles:
 * Debit 2004 (Outward Clearing Payable) / Credit 1002 (Bank Settlement Account).
 */
export const postExternalTransferSettlementGLJournal = async ({
  transfer,
  utrNumber = "",
  postedBy,
  session,
}) => {
  const byCode = await ensureGLAccountsByCodes(["1002", "2004"], postedBy, session);
  const amountPaise = transfer.amountPaise;
  const rail = (transfer.paymentRail || "external").toUpperCase();

  return postJournalEntry({
    narration: `${rail} settlement (${transfer.transferReference}${utrNumber ? ` • UTR ${utrNumber}` : ""})`,
    lines: [
      {
        glAccount: byCode.get("2004"),
        entryType: "debit",
        amountPaise,
        description: `Clear ${rail} outward payable (${transfer.transferReference})`,
      },
      {
        glAccount: byCode.get("1002"),
        entryType: "credit",
        amountPaise,
        description: `${rail} settlement outflow${utrNumber ? ` (${utrNumber})` : ""}`,
      },
    ],
    postedBy,
    sourceModule: "settlement",
    referenceId: transfer._id,
    referenceNumber: transfer.transferReference,
    session,
  });
};

/**
 * Posts a customer service charge GL journal:
 * Debit Customer Liability (2001-2003) / Credit 4001 (Service Charge Income).
 */
export const postServiceChargeGLJournal = async ({
  accountDoc,
  amountPaise,
  narration,
  referenceId,
  referenceNumber,
  postedBy,
  session,
}) => {
  const liabCode =
    LIABILITY_CODE_BY_ACCOUNT_TYPE[accountDoc?.accountType] || "2001";
  const byCode = await ensureGLAccountsByCodes([liabCode, "4001"], postedBy, session);

  return postJournalEntry({
    narration,
    lines: [
      {
        glAccount: byCode.get(liabCode),
        entryType: "debit",
        amountPaise,
        description: `Service fee debit ${accountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get("4001"),
        entryType: "credit",
        amountPaise,
        description: narration.slice(0, 200),
      },
    ],
    postedBy,
    sourceModule: "clearing",
    referenceId,
    referenceNumber,
    session,
  });
};

/**
 * Computes the Trial Balance across all GL accounts in integer paise.
 */
export const getTrialBalance = async ({ asOfDate } = {}) => {
  const match = {};
  if (asOfDate) {
    const dt = new Date(asOfDate);
    if (Number.isNaN(dt.getTime())) {
      throw new LedgerError("Invalid asOfDate filter", 400);
    }
    match.entryDate = { $lte: dt };
  }

  const [accounts, totals] = await Promise.all([
    GLAccount.find().sort({ accountCode: 1 }).lean(),
    JournalEntry.aggregate([
      ...(Object.keys(match).length ? [{ $match: match }] : []),
      { $unwind: "$lines" },
      {
        $group: {
          _id: "$lines.glAccount",
          debitPaise: {
            $sum: {
              $cond: [
                { $eq: ["$lines.entryType", "debit"] },
                "$lines.amountPaise",
                0,
              ],
            },
          },
          creditPaise: {
            $sum: {
              $cond: [
                { $eq: ["$lines.entryType", "credit"] },
                "$lines.amountPaise",
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  const byId = new Map(totals.map((t) => [t._id.toString(), t]));
  let grandTotalDebitPaise = 0;
  let grandTotalCreditPaise = 0;

  const rows = accounts.map((acc) => {
    const agg = byId.get(acc._id.toString()) || {
      debitPaise: 0,
      creditPaise: 0,
    };

    grandTotalDebitPaise += agg.debitPaise;
    grandTotalCreditPaise += agg.creditPaise;

    const netPaise =
      acc.normalBalance === "debit"
        ? agg.debitPaise - agg.creditPaise
        : agg.creditPaise - agg.debitPaise;

    return {
      glAccountId: acc._id,
      accountCode: acc.accountCode,
      accountName: acc.accountName,
      category: acc.category,
      normalBalance: acc.normalBalance,
      status: acc.status,
      debitPaise: agg.debitPaise,
      creditPaise: agg.creditPaise,
      debit: paiseToRupees(agg.debitPaise),
      credit: paiseToRupees(agg.creditPaise),
      netBalancePaise: netPaise,
      netBalance: paiseToRupees(netPaise),
    };
  });

  return {
    rows,
    grandTotalDebitPaise,
    grandTotalCreditPaise,
    grandTotalDebit: paiseToRupees(grandTotalDebitPaise),
    grandTotalCredit: paiseToRupees(grandTotalCreditPaise),
    isBalanced: grandTotalDebitPaise === grandTotalCreditPaise,
  };
};

/**
 * Returns paginated journal lines and net balance for a specific GL account.
 */
export const getGLAccountLedger = async ({
  glAccountId,
  page = 1,
  limit = 20,
}) => {
  if (!mongoose.Types.ObjectId.isValid(glAccountId)) {
    throw new LedgerError("Invalid GL account ID", 400);
  }

  const glAccount = await GLAccount.findById(glAccountId).lean();
  if (!glAccount) {
    throw new LedgerError("GL account not found", 404);
  }

  const objectId = new mongoose.Types.ObjectId(glAccountId);
  const skip = (page - 1) * limit;

  const [summaryRows, lineRows, totalCountRows] = await Promise.all([
    JournalEntry.aggregate([
      { $match: { "lines.glAccount": objectId } },
      { $unwind: "$lines" },
      { $match: { "lines.glAccount": objectId } },
      {
        $group: {
          _id: null,
          debitPaise: {
            $sum: {
              $cond: [
                { $eq: ["$lines.entryType", "debit"] },
                "$lines.amountPaise",
                0,
              ],
            },
          },
          creditPaise: {
            $sum: {
              $cond: [
                { $eq: ["$lines.entryType", "credit"] },
                "$lines.amountPaise",
                0,
              ],
            },
          },
        },
      },
    ]),
    JournalEntry.aggregate([
      { $match: { "lines.glAccount": objectId } },
      { $unwind: "$lines" },
      { $match: { "lines.glAccount": objectId } },
      { $sort: { entryDate: -1, createdAt: -1 } },
      { $skip: skip },
      { $limit: limit },
      {
        $project: {
          journalId: "$_id",
          journalNumber: 1,
          entryDate: 1,
          sourceModule: 1,
          referenceNumber: 1,
          narration: 1,
          status: 1,
          entryType: "$lines.entryType",
          amountPaise: "$lines.amountPaise",
          description: "$lines.description",
        },
      },
    ]),
    JournalEntry.aggregate([
      { $match: { "lines.glAccount": objectId } },
      { $unwind: "$lines" },
      { $match: { "lines.glAccount": objectId } },
      { $count: "total" },
    ]),
  ]);

  const debitPaise = summaryRows[0]?.debitPaise || 0;
  const creditPaise = summaryRows[0]?.creditPaise || 0;
  const netBalancePaise =
    glAccount.normalBalance === "debit"
      ? debitPaise - creditPaise
      : creditPaise - debitPaise;

  const total = totalCountRows[0]?.total || 0;

  return {
    glAccount,
    summary: {
      debitPaise,
      creditPaise,
      debit: paiseToRupees(debitPaise),
      credit: paiseToRupees(creditPaise),
      netBalancePaise,
      netBalance: paiseToRupees(netBalancePaise),
    },
    entries: lineRows.map((row) => ({
      ...row,
      amount: paiseToRupees(row.amountPaise),
    })),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};
