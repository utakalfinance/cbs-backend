import mongoose from "mongoose";
import Account from "../models/Account.js";
import JournalEntry from "../models/JournalEntry.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Transaction from "../models/Transaction.js";
import {
  buildAccountBranchFilter,
  canBypassBranchScope,
  getBranchScopedAccountIds,
} from "../services/branchScope.service.js";

const escapeCsvCell = (val) => {
  const s = String(val ?? "");
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${neutralized.replaceAll('"', '""')}"`;
};

const deriveCategoryFromTx = (tx) => {
  if (tx.category && tx.category !== "other") return tx.category;
  const desc = (tx.description || "").toLowerCase();
  if (desc.includes("reversal") || desc.includes("refund") || desc.includes("bounced")) {
    return "reversal";
  }
  if (desc.includes("fee") || desc.includes("charge")) return "fee_charge";
  if (desc.includes("loan disbursement")) return "loan_disbursement";
  if (desc.includes("loan emi") || desc.includes("repayment")) return "loan_repayment";
  if (desc.includes("fixed deposit opening") || desc.includes("fd opening")) return "fd_opening";
  if (desc.includes("fixed deposit") || desc.includes("fd maturity") || desc.includes("fd renewal")) {
    return "fd_maturity";
  }
  if (desc.includes("recurring deposit opening") || desc.includes("rd opening")) return "rd_opening";
  if (desc.includes("rd installment")) return "rd_installment";
  if (desc.includes("rd maturity") || desc.includes("recurring deposit")) return "rd_maturity";
  if (desc.includes("interest credit")) return "interest_credit";
  if (desc.includes("closure settlement")) return "account_closure";
  return tx.transactionType || "other";
};

const resolveGlCounterparty = (tx, category) => {
  if (tx.counterpartyLabel) return tx.counterpartyLabel;
  const ch = (tx.channel || "").toLowerCase();
  const gl = tx.settlementGlCode || "";

  if (category === "loan_disbursement" || category === "loan_repayment") {
    return "Loan Portfolio (GL 1101)";
  }
  if (category === "interest_credit") {
    return "Interest Expense (GL 5001)";
  }
  if (category === "fd_opening" || category === "fd_maturity") {
    return "FD Liability Pool (GL 2002)";
  }
  if (category === "rd_opening" || category === "rd_installment" || category === "rd_maturity") {
    return "RD Liability Pool (GL 2003)";
  }
  if (category === "fee_charge") {
    return "Fee & Commission Income (GL 4001)";
  }
  if (gl === "1001" || ch === "cash") return "Cash Counter (GL 1001)";
  if (gl === "1004" || ch === "cheque") return "Cheque Clearing (GL 1004)";
  if (gl === "2004" || ["neft", "rtgs", "imps", "upi"].includes(ch)) {
    return `Outward ${ch ? ch.toUpperCase() : "Clearing"} (GL ${gl || "2004"})`;
  }
  if (gl === "1002" || ch === "bank_transfer") return "Bank / Nostro Clearing (GL 1002)";
  return "";
};

const resolveDisplayStatus = (tx) => {
  if (tx.status === "reversed") return "reversed";
  if (tx.status === "rejected") return "rejected";
  if (tx.status === "pending") return "pending";
  if (tx.status === "approved") {
    if (tx.channel === "cheque" && tx.ledgerPosted && !tx.valueDate) {
      return "pending_clearing";
    }
    return "posted";
  }
  return tx.status;
};

const serializeTransaction = (txDoc) => {
  const tx = typeof txDoc.toObject === "function" ? txDoc.toObject() : { ...txDoc };
  const displayCategory = deriveCategoryFromTx(tx);
  const displayStatus = resolveDisplayStatus(tx);
  const glLabel = resolveGlCounterparty(tx, displayCategory);

  const hasFrom = Boolean(tx.fromAccount?.accountNumber);
  const hasTo = Boolean(tx.toAccount?.accountNumber);

  let displaySource = hasFrom ? tx.fromAccount.accountNumber : "";
  let displayDestination = hasTo ? tx.toAccount.accountNumber : "";

  if (!hasFrom && hasTo) {
    displaySource = glLabel || "Bank Clearing / GL";
  } else if (hasFrom && !hasTo) {
    displayDestination = glLabel || "Bank Clearing / GL";
  } else if (!hasFrom && !hasTo) {
    displaySource = "Unlinked Legacy Entry";
    displayDestination = glLabel || "Legacy Counterparty";
  }

  const branchObj =
    tx.branch || tx.fromAccount?.branch || tx.toAccount?.branch || null;

  return {
    ...tx,
    displayCategory,
    displayStatus,
    displaySource,
    displayDestination,
    displayBranch: branchObj
      ? {
          _id: branchObj._id,
          branchCode: branchObj.branchCode,
          branchName: branchObj.branchName,
        }
      : null,
  };
};

const buildTransactionFilter = async (req) => {
  const {
    status,
    transactionType,
    category,
    channel,
    accountId,
    branchId,
    fromDate,
    toDate,
    search,
  } = req.query;

  const conditions = [];

  const branchFilter = await buildAccountBranchFilter(req.user, [
    "fromAccount",
    "toAccount",
  ]);
  if (Object.keys(branchFilter).length > 0) {
    conditions.push(branchFilter);
  } else if (branchId && mongoose.Types.ObjectId.isValid(branchId)) {
    const branchAccounts = await Account.find({ branch: branchId })
      .select("_id")
      .lean();
    const ids = branchAccounts.map((a) => a._id);
    conditions.push({
      $or: [
        { branch: branchId },
        { fromAccount: { $in: ids } },
        { toAccount: { $in: ids } },
      ],
    });
  }

  if (status) {
    if (status === "posted") {
      conditions.push({
        status: "approved",
        $nor: [{ channel: "cheque", valueDate: null }],
      });
    } else if (status === "pending_clearing") {
      conditions.push({
        status: "approved",
        channel: "cheque",
        valueDate: null,
      });
    } else {
      conditions.push({ status });
    }
  }

  if (transactionType) {
    conditions.push({ transactionType });
  }

  if (category) {
    conditions.push({ category });
  }

  if (channel) {
    conditions.push({ channel });
  }

  if (fromDate || toDate) {
    const createdAtRange = {};
    if (fromDate) {
      const start = new Date(fromDate);
      if (!Number.isNaN(start.getTime())) {
        createdAtRange.$gte = start;
      }
    }
    if (toDate) {
      const end = new Date(toDate);
      if (!Number.isNaN(end.getTime())) {
        end.setHours(23, 59, 59, 999);
        createdAtRange.$lte = end;
      }
    }
    if (Object.keys(createdAtRange).length > 0) {
      conditions.push({ createdAt: createdAtRange });
    }
  }

  if (accountId) {
    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      const err = new Error("Invalid account ID");
      err.statusCode = 400;
      throw err;
    }
    conditions.push({
      $or: [{ fromAccount: accountId }, { toAccount: accountId }],
    });
  }

  if (search?.trim()) {
    const cleanSearch = search.trim().slice(0, 100);
    const escapedSearch = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = { $regex: escapedSearch, $options: "i" };

    const matchingAccounts = await Account.find({ accountNumber: regex })
      .select("_id")
      .limit(25)
      .lean();
    const matchedAccIds = matchingAccounts.map((a) => a._id);

    const orClauses = [
      { referenceNumber: regex },
      { utrNumber: regex },
      { description: regex },
      { counterpartyLabel: regex },
    ];
    if (matchedAccIds.length > 0) {
      orClauses.push(
        { fromAccount: { $in: matchedAccIds } },
        { toAccount: { $in: matchedAccIds } }
      );
    }
    conditions.push({ $or: orClauses });
  }

  return conditions.length > 0 ? { $and: conditions } : {};
};

const POPULATE_SPEC = [
  {
    path: "fromAccount",
    select: "accountNumber accountType branch",
    populate: { path: "branch", select: "branchCode branchName" },
  },
  {
    path: "toAccount",
    select: "accountNumber accountType branch",
    populate: { path: "branch", select: "branchCode branchName" },
  },
  { path: "branch", select: "branchCode branchName" },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
];

// GET ALL TRANSACTIONS (READ-ONLY MASTER LEDGER LOG, BRANCH-SCOPED)
export const getTransactions = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 15)
    );

    const filter = await buildTransactionFilter(req);

    const [transactions, total, summaryAgg] = await Promise.all([
      Transaction.find(filter)
        .populate(POPULATE_SPEC)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),

      Transaction.countDocuments(filter),

      Transaction.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            totalCreditPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$transactionType", "deposit"] },
                      { $eq: ["$status", "approved"] },
                    ],
                  },
                  "$amountPaise",
                  0,
                ],
              },
            },
            totalDebitPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$transactionType", "withdrawal"] },
                      { $eq: ["$status", "approved"] },
                    ],
                  },
                  "$amountPaise",
                  0,
                ],
              },
            },
            totalTransferPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$transactionType", "transfer"] },
                      { $eq: ["$status", "approved"] },
                    ],
                  },
                  "$amountPaise",
                  0,
                ],
              },
            },
            reversedCount: {
              $sum: {
                $cond: [{ $eq: ["$status", "reversed"] }, 1, 0],
              },
            },
            pendingClearingCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$channel", "cheque"] },
                      { $eq: ["$valueDate", null] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    const rawSummary = summaryAgg[0] || {};
    const summary = {
      totalCount: total,
      totalCreditAmount: (rawSummary.totalCreditPaise || 0) / 100,
      totalDebitAmount: (rawSummary.totalDebitPaise || 0) / 100,
      totalTransferAmount: (rawSummary.totalTransferPaise || 0) / 100,
      reversedCount: rawSummary.reversedCount || 0,
      pendingClearingCount: rawSummary.pendingClearingCount || 0,
    };

    return res.status(200).json({
      success: true,
      data: transactions.map(serializeTransaction),
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error("Get transactions error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transactions",
    });
  }
};

// EXPORT TRANSACTIONS CSV (BRANCH-SCOPED)
export const exportTransactionsCsv = async (req, res) => {
  try {
    const filter = await buildTransactionFilter(req);

    const rows = await Transaction.find(filter)
      .populate(POPULATE_SPEC)
      .sort({ createdAt: -1 })
      .limit(1000);

    const header = [
      "Reference",
      "Category",
      "Channel",
      "Source (DR)",
      "Destination (CR)",
      "Amount (INR)",
      "Status",
      "UTR / Ref",
      "Settlement GL",
      "Branch",
      "Description",
      "Posting Date",
      "Value Date",
      "Maker",
      "Checker",
    ];

    const lines = [header.map(escapeCsvCell).join(",")];
    for (const raw of rows) {
      const tx = serializeTransaction(raw);
      lines.push(
        [
          tx.referenceNumber,
          tx.displayCategory,
          (tx.channel || "system").toUpperCase(),
          tx.displaySource,
          tx.displayDestination,
          Number(tx.amount || 0).toFixed(2),
          tx.displayStatus,
          tx.utrNumber || "",
          tx.settlementGlCode || "",
          tx.displayBranch?.branchCode || "",
          tx.description || "",
          tx.createdAt ? new Date(tx.createdAt).toISOString() : "",
          tx.valueDate ? new Date(tx.valueDate).toISOString() : "Pending Clearing",
          tx.initiatedBy?.name || "",
          tx.approvedBy?.name || "",
        ]
          .map(escapeCsvCell)
          .join(",")
      );
    }

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="master-transaction-log-${new Date().toISOString().slice(0, 10)}.csv"`
    );
    return res.status(200).send(lines.join("\n"));
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error("Export transactions CSV error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to export transactions CSV",
    });
  }
};

// GET TRANSACTION BY ID (BRANCH-SCOPED, WITH SUB-LEDGER & GL JOURNAL LEGS)
export const getTransactionById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transaction ID",
      });
    }

    const transaction = await Transaction.findById(id).populate(POPULATE_SPEC);

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Transaction not found",
      });
    }

    if (!canBypassBranchScope(req.user)) {
      const allowedIds = await getBranchScopedAccountIds(req.user);
      if (allowedIds !== null) {
        const allowedSet = new Set(allowedIds.map((aid) => String(aid)));
        const fromMatch =
          transaction.fromAccount &&
          allowedSet.has(String(transaction.fromAccount._id || transaction.fromAccount));
        const toMatch =
          transaction.toAccount &&
          allowedSet.has(String(transaction.toAccount._id || transaction.toAccount));
        if (!fromMatch && !toMatch) {
          return res.status(403).json({
            success: false,
            message: "Access denied: transaction belongs to a different branch.",
          });
        }
      }
    }

    const [ledgerEntries, journalEntry] = await Promise.all([
      LedgerEntry.find({ transaction: transaction._id })
        .populate("account", "accountNumber accountType")
        .populate("postedBy", "name employeeId")
        .sort({ entryType: 1 })
        .lean(),
      JournalEntry.findOne({
        $or: [
          { referenceId: transaction._id },
          { referenceNumber: transaction.referenceNumber },
        ],
      })
        .populate("lines.glAccount", "code name type")
        .lean(),
    ]);

    const payload = {
      ...serializeTransaction(transaction),
      ledgerEntries: ledgerEntries.map((le) => ({
        ...le,
        amount: le.amountPaise / 100,
      })),
      journalEntry: journalEntry || null,
    };

    return res.status(200).json({
      success: true,
      data: payload,
    });
  } catch (error) {
    console.error("Get transaction details error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transaction details",
    });
  }
};
