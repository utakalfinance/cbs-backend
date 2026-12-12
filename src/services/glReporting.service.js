import mongoose from "mongoose";
import GLAccount from "../models/GLAccount.js";
import JournalEntry from "../models/JournalEntry.js";
import { LedgerError } from "../utils/LedgerError.js";
import { paiseToRupees } from "../utils/money.js";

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
  const accountLineMatch = [
    { $match: { "lines.glAccount": objectId } },
    { $unwind: "$lines" },
    { $match: { "lines.glAccount": objectId } },
  ];

  const [summaryRows, lineRows, totalCountRows] = await Promise.all([
    JournalEntry.aggregate([
      ...accountLineMatch,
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
      ...accountLineMatch,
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
    JournalEntry.aggregate([...accountLineMatch, { $count: "total" }]),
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
