import mongoose from "mongoose";
import Account from "../models/Account.js";
import AssociateCommission from "../models/AssociateCommission.js";
import Customer from "../models/Customer.js";
import DailyCollectionBatch from "../models/DailyCollectionBatch.js";
import GLAccount from "../models/GLAccount.js";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import SavingsProduct from "../models/SavingsProduct.js";
import TermDepositProduct from "../models/TermDepositProduct.js";
import Transaction from "../models/Transaction.js";
import User from "../models/user.model.js";
import { ensureDefaultTermDepositProducts } from "../controllers/termDepositProduct.controller.js";
import { canBypassBranchScope, resolveUserBranch } from "./branchScope.service.js";
import { escapeRegex } from "./dailyCollectionAssociate.service.js";
import { ensureGLAccountsByCodes, postJournalEntry } from "./gl.service.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import { refreshLoanDpdState } from "./loanHelpers.service.js";
import {
  assertValidObjectId,
  getMakerCheckerPolicy,
} from "./makerChecker.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { notifyLoanEvent, notifyRdEvent } from "./productNotification.service.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const BATCH_POPULATE = [
  { path: "branch", select: "branchCode branchName" },
  { path: "associateUser", select: "name email associateMemberId branchCode" },
  { path: "submittedBy", select: "name role employeeId associateMemberId" },
  { path: "approvedBy", select: "name role employeeId" },
  { path: "rejectedBy", select: "name role employeeId" },
  { path: "entries.customer", select: "customerCode fullName phone" },
  { path: "entries.account", select: "accountNumber accountType" },
  { path: "entries.recurringDeposit", select: "rdNumber monthlyInstallmentPaise" },
  { path: "entries.loan", select: "loanNumber loanType repaymentFrequency" },
];

const prepareBatchEntry = async ({
  raw,
  lineNumber,
  rdSchemeByTenure,
  defaultSavings,
}) => {
  const entryType = raw.entryType;
  if (!["savings_deposit", "rd_installment", "loan_emi"].includes(entryType)) {
    throw new LedgerError(`Line ${lineNumber}: Invalid collection entryType.`, 400);
  }

  let amountPaise;
  try {
    amountPaise = rupeesToPaise(raw.amount);
  } catch (err) {
    throw new LedgerError(`Line ${lineNumber}: ${err.message}`, 400);
  }

  if (!raw.customerId || !mongoose.Types.ObjectId.isValid(raw.customerId)) {
    throw new LedgerError(`Line ${lineNumber}: Valid customer is required.`, 400);
  }

  const customer = await Customer.findOne({
    _id: raw.customerId,
    status: "active",
  })
    .select("_id homeBranch")
    .lean();

  if (!customer) {
    throw new LedgerError(`Line ${lineNumber}: Active customer not found.`, 404);
  }

  let commissionPercent = 0;
  let targetRef = "";
  let accountId = null;
  let rdId = null;
  let rdInstallmentNumber = null;
  let loanId = null;
  let loanInstallmentNumber = null;

  if (entryType === "savings_deposit") {
    if (!raw.accountId || !mongoose.Types.ObjectId.isValid(raw.accountId)) {
      throw new LedgerError(`Line ${lineNumber}: Savings account is required.`, 400);
    }
    const account = await Account.findOne({
      _id: raw.accountId,
      customer: customer._id,
      accountType: "savings",
      status: "active",
    })
      .populate("savingsProduct", "agentCommissionPercent")
      .lean();

    if (!account) {
      throw new LedgerError(
        `Line ${lineNumber}: Active savings account not found for customer.`,
        404
      );
    }
    accountId = account._id;
    targetRef = account.accountNumber;
    commissionPercent = Number(
      account.savingsProduct?.agentCommissionPercent ??
        defaultSavings?.agentCommissionPercent ??
        0
    );
  } else if (entryType === "rd_installment") {
    if (
      !raw.recurringDepositId ||
      !mongoose.Types.ObjectId.isValid(raw.recurringDepositId)
    ) {
      throw new LedgerError(`Line ${lineNumber}: Recurring Deposit is required.`, 400);
    }
    const rd = await RecurringDeposit.findOne({
      _id: raw.recurringDepositId,
      customer: customer._id,
      status: "active",
    }).lean();

    if (!rd) {
      throw new LedgerError(
        `Line ${lineNumber}: Active Recurring Deposit not found.`,
        404
      );
    }
    const inst = raw.rdInstallmentNumber
      ? rd.installments.find(
          (x) => x.installmentNumber === Number(raw.rdInstallmentNumber)
        )
      : rd.installments.find((x) => x.status !== "paid");

    if (!inst || inst.status === "paid") {
      throw new LedgerError(
        `Line ${lineNumber}: No unpaid RD installment found for ${rd.rdNumber}.`,
        400
      );
    }
    if (amountPaise !== inst.amountPaise) {
      throw new LedgerError(
        `Line ${lineNumber}: RD installment #${inst.installmentNumber} requires exact amount ₹${paiseToRupees(inst.amountPaise).toFixed(2)}.`,
        400
      );
    }
    rdId = rd._id;
    rdInstallmentNumber = inst.installmentNumber;
    accountId = rd.account;
    targetRef = `${rd.rdNumber} (#${inst.installmentNumber})`;
    const scheme = rdSchemeByTenure.get(rd.tenureMonths);
    commissionPercent = Number(scheme?.agentCommissionPercent || 0);
  } else if (entryType === "loan_emi") {
    if (!raw.loanId || !mongoose.Types.ObjectId.isValid(raw.loanId)) {
      throw new LedgerError(`Line ${lineNumber}: Disbursed Loan is required.`, 400);
    }
    const loan = await Loan.findOne({
      _id: raw.loanId,
      customer: customer._id,
      status: "disbursed",
    })
      .populate("loanProduct", "agentCommissionPercent")
      .lean();

    if (!loan) {
      throw new LedgerError(
        `Line ${lineNumber}: Active disbursed loan not found.`,
        404
      );
    }
    const inst = raw.loanInstallmentNumber
      ? loan.emiSchedule.find(
          (x) => x.installmentNumber === Number(raw.loanInstallmentNumber)
        )
      : loan.emiSchedule.find((x) => x.status !== "paid");

    if (!inst || inst.status === "paid") {
      throw new LedgerError(
        `Line ${lineNumber}: No unpaid EMI installment found for ${loan.loanNumber}.`,
        400
      );
    }

    const minInstallmentPaise = inst.principalPaise + inst.interestPaise;
    if (amountPaise < minInstallmentPaise) {
      throw new LedgerError(
        `Line ${lineNumber}: Amount for ${loan.loanNumber} EMI #${inst.installmentNumber} cannot be less than ₹${paiseToRupees(minInstallmentPaise).toFixed(2)}.`,
        400
      );
    }

    loanId = loan._id;
    loanInstallmentNumber = inst.installmentNumber;
    targetRef = `${loan.loanNumber} (EMI #${inst.installmentNumber})`;
    commissionPercent = Number(loan.loanProduct?.agentCommissionPercent || 0);
  }

  const commissionPaise = Math.round(amountPaise * (commissionPercent / 100));

  return {
    customerHomeBranch: customer.homeBranch || null,
    amountPaise,
    commissionPaise,
    entry: {
      lineNumber,
      entryType,
      customer: customer._id,
      account: accountId,
      recurringDeposit: rdId,
      rdInstallmentNumber,
      loan: loanId,
      loanInstallmentNumber,
      targetRef,
      amount: paiseToRupees(amountPaise),
      amountPaise,
      receiptRef: String(raw.receiptRef || "").trim().slice(0, 80),
      remarks: String(raw.remarks || "").trim().slice(0, 250),
      commissionPercent,
      commissionPaise,
      status: "pending",
    },
  };
};

export const createCollectionBatchForUser = async ({ body, user }) => {
  const {
    collectionDate,
    associateUserId,
    associateMemberId,
    associateName,
    associateMobile,
    entries,
    notes = "",
  } = body || {};

  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 100) {
    throw new LedgerError(
      "Batch must include between 1 and 100 collection entries.",
      400
    );
  }

  const isAssociateUser = Boolean(user.isAssociate || user.role === "associate");
  let resolvedAssocUser = isAssociateUser ? user : null;

  if (
    !isAssociateUser &&
    associateUserId &&
    mongoose.Types.ObjectId.isValid(associateUserId)
  ) {
    resolvedAssocUser = await User.findOne({
      _id: associateUserId,
      $or: [{ isAssociate: true }, { role: "associate" }],
    }).lean();
  }

  const resolvedAssocName = String(
    isAssociateUser ? user.name : resolvedAssocUser?.name || associateName || ""
  ).trim();

  const resolvedAssocMemberId = String(
    isAssociateUser
      ? user.associateMemberId || ""
      : resolvedAssocUser?.associateMemberId || associateMemberId || ""
  )
    .trim()
    .toUpperCase();

  if (!resolvedAssocName) {
    throw new LedgerError(
      "Associate name or Associate Member selection is required.",
      400
    );
  }

  await ensureDefaultTermDepositProducts(user._id);
  const [rdProducts, defaultSavings] = await Promise.all([
    TermDepositProduct.find({ depositType: "rd", status: "active" }).lean(),
    SavingsProduct.findOne({ isDefault: true }).lean(),
  ]);
  const rdSchemeByTenure = new Map(rdProducts.map((t) => [t.tenureMonths, t]));

  const userBranch = await resolveUserBranch(resolvedAssocUser || user);
  let batchBranchId = userBranch?._id || null;

  const preparedEntries = [];
  let totalAmountPaise = 0;
  let totalCommissionPaise = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const resEntry = await prepareBatchEntry({
      raw: entries[i] || {},
      lineNumber: i + 1,
      rdSchemeByTenure,
      defaultSavings,
    });
    if (!batchBranchId && resEntry.customerHomeBranch) {
      batchBranchId = resEntry.customerHomeBranch;
    }
    totalAmountPaise += resEntry.amountPaise;
    totalCommissionPaise += resEntry.commissionPaise;
    preparedEntries.push(resEntry.entry);
  }

  const parsedDate = collectionDate ? new Date(collectionDate) : new Date();
  const safeDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

  const batch = await DailyCollectionBatch.create({
    batchNumber: generateReferenceCode("DCB", 3),
    collectionDate: safeDate,
    branch: batchBranchId,
    associateUser: resolvedAssocUser?._id || null,
    associateMemberId: resolvedAssocMemberId,
    associateName: resolvedAssocName,
    associateMobile: String(associateMobile || "").trim().slice(0, 20),
    entrySource: isAssociateUser ? "associate_self" : "staff_behalf",
    submittedBy: user._id,
    entries: preparedEntries,
    totalEntriesCount: preparedEntries.length,
    totalAmount: paiseToRupees(totalAmountPaise),
    totalAmountPaise,
    totalCommissionPaise,
    notes: String(notes || "").trim().slice(0, 400),
    status: "pending_approval",
  });

  const populated = await DailyCollectionBatch.findById(batch._id)
    .populate(BATCH_POPULATE)
    .lean();

  return {
    batchNumber: batch.batchNumber,
    data: populated,
  };
};

export const listCollectionBatchesForUser = async ({ query, user }) => {
  const { status, search = "", page = 1, limit = 15 } = query;
  const filter = {};

  if (user.isAssociate || user.role === "associate") {
    filter.$or = [
      { associateUser: user._id },
      { submittedBy: user._id },
      ...(user.associateMemberId
        ? [{ associateMemberId: user.associateMemberId }]
        : []),
    ];
  } else if (!canBypassBranchScope(user)) {
    const userBranch = await resolveUserBranch(user);
    if (userBranch) {
      filter.$or = [{ branch: userBranch._id }, { branch: null }];
    }
  }

  if (status) filter.status = status;
  if (String(search).trim()) {
    const rx = new RegExp(escapeRegex(String(search).trim()), "i");
    const searchCond = {
      $or: [
        { batchNumber: rx },
        { associateName: rx },
        { associateMemberId: rx },
      ],
    };
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, searchCond];
      delete filter.$or;
    } else {
      Object.assign(filter, searchCond);
    }
  }

  const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 15));

  const [batches, total, summaryAgg] = await Promise.all([
    DailyCollectionBatch.find(filter)
      .populate(BATCH_POPULATE)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean(),
    DailyCollectionBatch.countDocuments(filter),
    DailyCollectionBatch.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amountPaise: { $sum: "$totalAmountPaise" },
          commissionPaise: { $sum: "$totalCommissionPaise" },
        },
      },
    ]),
  ]);

  return {
    data: batches,
    summary: summaryAgg,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
  };
};

const postSavingsEntry = async ({
  entry,
  batch,
  assocLabel,
  userId,
  now,
  session,
}) => {
  const account = await Account.findOne({
    _id: entry.account,
    status: "active",
  }).session(session);
  if (!account) {
    throw new LedgerError(
      `Line ${entry.lineNumber}: Savings account ${entry.targetRef} is no longer active.`,
      409
    );
  }

  const [tx] = await Transaction.create(
    [
      {
        referenceNumber: generateTransactionReference(),
        transactionType: "deposit",
        category: "deposit",
        channel: "cash",
        settlementGlCode: "1001",
        counterpartyLabel: `${assocLabel} (GL 1001)`.slice(0, 180),
        valueDate: now,
        fromAccount: null,
        toAccount: account._id,
        amount: entry.amount,
        amountPaise: entry.amountPaise,
        currency: "INR",
        description:
          entry.remarks ||
          `Daily savings collection via ${batch.associateName} (${batch.batchNumber})`,
        status: "approved",
        initiatedBy: batch.submittedBy,
        approvedBy: userId,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await postTransactionToLedger({ transaction: tx, postedBy: userId, session });

  entry.status = "posted";
  entry.postedTransaction = tx._id;
  entry.postedReceiptNumber = tx.referenceNumber;
};

const postRdEntry = async ({
  entry,
  batch,
  assocLabel,
  userId,
  now,
  session,
}) => {
  const rd = await RecurringDeposit.findOne({
    _id: entry.recurringDeposit,
    status: "active",
  }).session(session);
  if (!rd) {
    throw new LedgerError(
      `Line ${entry.lineNumber}: Recurring Deposit ${entry.targetRef} is no longer active.`,
      409
    );
  }
  const inst = rd.installments.find(
    (i) => i.installmentNumber === entry.rdInstallmentNumber
  );
  if (!inst || inst.status === "paid") {
    throw new LedgerError(
      `Line ${entry.lineNumber}: RD installment #${entry.rdInstallmentNumber} is already paid.`,
      409
    );
  }

  const [tx] = await Transaction.create(
    [
      {
        referenceNumber: generateTransactionReference(),
        transactionType: "deposit",
        category: "deposit",
        channel: "cash",
        settlementGlCode: "1001",
        counterpartyLabel: `${assocLabel} (GL 1001)`.slice(0, 180),
        valueDate: now,
        fromAccount: null,
        toAccount: rd.account,
        amount: paiseToRupees(inst.amountPaise),
        amountPaise: inst.amountPaise,
        currency: "INR",
        description: `RD Installment #${inst.installmentNumber} (${rd.rdNumber}) • ${assocLabel}`,
        status: "approved",
        initiatedBy: batch.submittedBy,
        approvedBy: userId,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await postTransactionToLedger({ transaction: tx, postedBy: userId, session });

  const rcpNo = generateReferenceCode("RDIR", 3);
  inst.status = "paid";
  inst.paidAt = now;
  inst.paidBy = userId;
  inst.transaction = tx._id;
  inst.receiptNumber = rcpNo;
  await rd.save({ session });

  entry.status = "posted";
  entry.postedTransaction = tx._id;
  entry.postedReceiptNumber = rcpNo;
  return { rdId: rd._id, installmentNumber: inst.installmentNumber };
};

const postLoanEmiEntry = async ({
  entry,
  batch,
  glMap,
  userId,
  now,
  session,
}) => {
  const loan = await Loan.findOne({
    _id: entry.loan,
    status: "disbursed",
  }).session(session);
  if (!loan) {
    throw new LedgerError(
      `Line ${entry.lineNumber}: Loan ${entry.targetRef} is no longer disbursed.`,
      409
    );
  }
  const inst = loan.emiSchedule.find(
    (i) => i.installmentNumber === entry.loanInstallmentNumber
  );
  if (!inst || inst.status === "paid") {
    throw new LedgerError(
      `Line ${entry.lineNumber}: EMI #${entry.loanInstallmentNumber} is already paid.`,
      409
    );
  }

  const interestPaidPaise = inst.interestPaise;
  const principalPaidPaise = inst.principalPaise;
  const penaltyPaidPaise = Math.max(
    0,
    entry.amountPaise - (interestPaidPaise + principalPaidPaise)
  );
  const totalDuePaise = principalPaidPaise + interestPaidPaise + penaltyPaidPaise;

  let journalDoc = null;
  if (
    glMap.has("1001") &&
    glMap.has("1003") &&
    glMap.has("4002") &&
    glMap.has("4003")
  ) {
    const lines = [
      {
        glAccount: glMap.get("1001"),
        entryType: "debit",
        amountPaise: totalDuePaise,
        description: `EMI #${inst.installmentNumber} collection via ${batch.associateName} (${loan.loanNumber})`,
      },
    ];
    if (principalPaidPaise > 0) {
      lines.push({
        glAccount: glMap.get("1003"),
        entryType: "credit",
        amountPaise: principalPaidPaise,
        description: `Principal repayment (${loan.loanNumber})`,
      });
    }
    if (interestPaidPaise > 0) {
      lines.push({
        glAccount: glMap.get("4002"),
        entryType: "credit",
        amountPaise: interestPaidPaise,
        description: `Loan interest income (${loan.loanNumber})`,
      });
    }
    if (penaltyPaidPaise > 0) {
      lines.push({
        glAccount: glMap.get("4003"),
        entryType: "credit",
        amountPaise: penaltyPaidPaise,
        description: `Late payment penalty (${loan.loanNumber})`,
      });
    }
    journalDoc = await postJournalEntry({
      narration: `Loan EMI #${inst.installmentNumber} associate collection (${loan.loanNumber} • ${batch.batchNumber})`,
      lines,
      postedBy: userId,
      sourceModule: "transaction",
      referenceId: loan._id,
      referenceNumber: loan.loanNumber,
      session,
    });
  }

  inst.penaltyPaise = penaltyPaidPaise;
  inst.paidAmountPaise = totalDuePaise;
  inst.status = "paid";
  inst.paidAt = now;

  loan.outstandingPrincipalPaise = Math.max(
    0,
    loan.outstandingPrincipalPaise - principalPaidPaise
  );
  loan.outstandingPrincipal = paiseToRupees(loan.outstandingPrincipalPaise);
  loan.totalRepaidPaise += totalDuePaise;
  loan.totalPenaltyPaidPaise += penaltyPaidPaise;

  if (loan.outstandingPrincipalPaise === 0) {
    loan.status = "closed";
    loan.closureType = "normal";
    loan.closedAt = now;
    loan.closedBy = userId;
    loan.dpd = 0;
    loan.assetClassification = "standard";
    loan.npaMarkedAt = null;
  } else {
    refreshLoanDpdState(loan, now, false);
  }
  await loan.save({ session });

  const repayRcp = generateReferenceCode("LRCP", 3);
  const [repay] = await LoanRepayment.create(
    [
      {
        receiptNumber: repayRcp,
        loan: loan._id,
        customer: loan.customer,
        installmentNumber: inst.installmentNumber,
        repaymentType: "emi",
        paymentMode: "cash",
        amount: paiseToRupees(totalDuePaise),
        amountPaise: totalDuePaise,
        penaltyPaidPaise,
        interestPaidPaise,
        principalPaidPaise,
        journalEntry: journalDoc?._id || null,
        collectedBy: batch.associateUser || userId,
      },
    ],
    { session }
  );

  entry.status = "posted";
  entry.postedRepayment = repay._id;
  entry.postedReceiptNumber = repayRcp;
  return { loanId: loan._id, repaymentId: repay._id };
};

export const approveCollectionBatchForUser = async ({
  id,
  cashHandedOver,
  approvalRemarks = "",
  user,
}) => {
  assertValidObjectId(id, "Invalid batch ID");

  const session = await mongoose.startSession();
  try {
    let approvedBatchId = null;
    let batchNotifications = [];

    await session.withTransaction(async () => {
      const now = new Date();
      const batch = await DailyCollectionBatch.findById(id).session(session);
      if (!batch) {
        throw new LedgerError("Collection batch not found", 404);
      }
      if (batch.status !== "pending_approval") {
        throw new LedgerError(
          `Batch is already ${batch.status.replaceAll("_", " ")}`,
          409
        );
      }

      const { enforceMakerChecker } = await getMakerCheckerPolicy(user, session);
      if (
        enforceMakerChecker &&
        batch.submittedBy.toString() === user._id.toString()
      ) {
        throw new LedgerError(
          "Maker-Checker: You cannot approve a collection batch you submitted.",
          403
        );
      }

      const cashHandedOverPaise =
        cashHandedOver !== undefined && cashHandedOver !== ""
          ? rupeesToPaise(cashHandedOver)
          : batch.totalAmountPaise;

      if (cashHandedOverPaise !== batch.totalAmountPaise) {
        throw new LedgerError(
          `Physical cash handed over (₹${paiseToRupees(cashHandedOverPaise).toFixed(2)}) must match batch total (₹${paiseToRupees(batch.totalAmountPaise).toFixed(2)}).`,
          400
        );
      }

      const glDocs = await GLAccount.find({
        accountCode: { $in: ["1001", "1003", "4002", "4003"] },
        status: "active",
      }).session(session);
      const glMap = new Map(glDocs.map((g) => [g.accountCode, g._id]));

      let totalAccruedCommissionPaise = 0;
      const postCommitNotifications = [];

      for (const entry of batch.entries) {
        const assocLabel = `Associate Collection (${batch.associateName}${
          batch.associateMemberId ? ` • ${batch.associateMemberId}` : ""
        }) • ${batch.batchNumber}`;

        if (entry.entryType === "savings_deposit") {
          await postSavingsEntry({
            entry,
            batch,
            assocLabel,
            userId: user._id,
            now,
            session,
          });
        } else if (entry.entryType === "rd_installment") {
          const rdMeta = await postRdEntry({
            entry,
            batch,
            assocLabel,
            userId: user._id,
            now,
            session,
          });
          if (rdMeta) {
            postCommitNotifications.push({ kind: "rd", ...rdMeta });
          }
        } else if (entry.entryType === "loan_emi") {
          const loanMeta = await postLoanEmiEntry({
            entry,
            batch,
            glMap,
            userId: user._id,
            now,
            session,
          });
          if (loanMeta) {
            postCommitNotifications.push({ kind: "loan", ...loanMeta });
          }
        }

        if (entry.commissionPaise > 0) {
          totalAccruedCommissionPaise += entry.commissionPaise;
        }
      }

      let accrualJournal = null;
      if (totalAccruedCommissionPaise > 0) {
        const commGl = await ensureGLAccountsByCodes(
          ["5002", "2006"],
          user._id,
          session
        );
        accrualJournal = await postJournalEntry({
          narration: `Associate commission accrual (${batch.associateName} • ${batch.batchNumber})`,
          lines: [
            {
              glAccount: commGl.get("5002"),
              entryType: "debit",
              amountPaise: totalAccruedCommissionPaise,
              description: `Commission expense for ${batch.batchNumber}`,
            },
            {
              glAccount: commGl.get("2006"),
              entryType: "credit",
              amountPaise: totalAccruedCommissionPaise,
              description: `Commission payable to ${batch.associateName}`,
            },
          ],
          postedBy: user._id,
          sourceModule: "system",
          referenceId: batch._id,
          referenceNumber: batch.batchNumber,
          session,
        });
      }

      const commDocs = batch.entries
        .filter((e) => e.commissionPaise > 0)
        .map((e) => ({
          commissionNumber: generateReferenceCode("COMM", 3),
          batch: batch._id,
          batchNumber: batch.batchNumber,
          associateUser: batch.associateUser,
          associateMemberId: batch.associateMemberId,
          associateName: batch.associateName,
          branch: batch.branch,
          entryType: e.entryType,
          customer: e.customer,
          sourceRef: e.targetRef,
          collectedAmountPaise: e.amountPaise,
          commissionPercent: e.commissionPercent,
          commissionPaise: e.commissionPaise,
          accrualJournalEntry: accrualJournal?._id || null,
          status: "accrued",
        }));

      if (commDocs.length > 0) {
        await AssociateCommission.insertMany(commDocs, { session });
      }

      batch.status = "approved";
      batch.cashHandedOverPaise = cashHandedOverPaise;
      batch.approvedBy = user._id;
      batch.approvedAt = now;
      batch.approvalRemarks = String(approvalRemarks || "").trim().slice(0, 300);
      await batch.save({ session });

      approvedBatchId = batch._id;
      batchNotifications = postCommitNotifications;
    });

    for (const item of batchNotifications) {
      if (item.kind === "rd") {
        notifyRdEvent({
          rdId: item.rdId,
          event: "rd_installment_paid",
          installmentNumber: item.installmentNumber,
          paymentMode: "cash",
        });
      } else if (item.kind === "loan") {
        notifyLoanEvent({
          loanId: item.loanId,
          event: "loan_emi_paid",
          repaymentId: item.repaymentId,
        });
      }
    }

    return DailyCollectionBatch.findById(approvedBatchId)
      .populate(BATCH_POPULATE)
      .lean();
  } finally {
    await session.endSession();
  }
};

export const rejectCollectionBatchForUser = async ({
  id,
  rejectionReason = "",
  user,
}) => {
  assertValidObjectId(id, "Invalid batch ID");
  if (!String(rejectionReason).trim()) {
    throw new LedgerError("Rejection reason is required.", 400);
  }

  const batch = await DailyCollectionBatch.findById(id);
  if (!batch) {
    throw new LedgerError("Collection batch not found", 404);
  }
  if (batch.status !== "pending_approval") {
    throw new LedgerError(
      `Batch is already ${batch.status.replaceAll("_", " ")}.`,
      409
    );
  }

  batch.status = "rejected";
  batch.rejectedBy = user._id;
  batch.rejectedAt = new Date();
  batch.rejectionReason = String(rejectionReason).trim().slice(0, 300);
  for (const e of batch.entries) {
    e.status = "rejected";
  }
  await batch.save();

  return DailyCollectionBatch.findById(batch._id).populate(BATCH_POPULATE).lean();
};
