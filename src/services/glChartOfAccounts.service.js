import mongoose from "mongoose";
import GLAccount from "../models/GLAccount.js";
import { LedgerError } from "../utils/LedgerError.js";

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

export const LIABILITY_CODE_BY_ACCOUNT_TYPE = {
  savings: "2001",
  current: "2005",
  fixed_deposit: "2002",
  recurring_deposit: "2003",
};

const DEFAULT_COA_BY_CODE = new Map(
  DEFAULT_COA.map((item) => [item.accountCode, item])
);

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
 * Ensures required system GL accounts exist and are active, returning a Map<code, ObjectId>.
 */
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
