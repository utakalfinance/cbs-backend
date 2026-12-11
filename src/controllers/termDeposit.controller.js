import crypto from "crypto";
import mongoose from "mongoose";
import Account, { buildStructuredAccountNumber } from "../models/Account.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import GLAccount from "../models/GLAccount.js";
import LedgerEntry from "../models/LedgerEntry.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "../services/gl.service.js";
import {
  getAccountBalancePaise,
  LedgerError,
  postTransactionToLedger,
} from "../services/ledger.service.js";
import {
  addMonths,
  calculateFDMaturity,
  calculateFDPrematurePayout,
  calculateRDMaturity,
  FD_MIN_INTEREST_DAYS,
  FD_PREMATURE_PENALTY_RATE,
} from "../services/termDepositCalc.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const buildRef = (prefix) => {
  const ts = Date.now().toString();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}${ts}${rnd}`;
};

const FD_POPULATE = [
  { path: "customer", select: "customerCode fullName phone" },
  { path: "account", select: "accountNumber accountType status currency nominee" },
  { path: "createdBy", select: "name employeeId" },
  { path: "closedBy", select: "name employeeId" },
  { path: "renewedFrom", select: "fdNumber" },
  { path: "renewedTo", select: "fdNumber" },
];

const RD_POPULATE = [
  { path: "customer", select: "customerCode fullName phone" },
  { path: "account", select: "accountNumber accountType status currency nominee" },
  { path: "createdBy", select: "name employeeId" },
  { path: "closedBy", select: "name employeeId" },
];

/**
 * Credits accrued interest to a term deposit account and posts
 * Debit 5001 (Interest Expense) / Credit 2002 or 2003 (FD/RD Liability) to GL.
 */
const postInterestAccrual = async ({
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

// ===================== FIXED DEPOSITS =====================

export const createFixedDeposit = async (req, res) => {
  const {
    customerId,
    principalAmount,
    interestRate,
    tenureMonths,
    autoRenew = false,
    nominee,
  } = req.body;

  if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
    return res.status(400).json({
      success: false,
      message: "Valid customer ID is required",
    });
  }

  let principalPaise;
  try {
    principalPaise = rupeesToPaise(principalAmount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const parsedRate = Number(interestRate);
  const parsedTenure = Number.parseInt(tenureMonths, 10);

  let calc;
  try {
    calc = calculateFDMaturity({
      principalPaise,
      annualRatePercent: parsedRate,
      tenureMonths: parsedTenure,
    });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const session = await mongoose.startSession();

  try {
    let createdFdId = null;

    await session.withTransaction(async () => {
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

      const now = new Date();
      const [fdAccount] = await Account.create(
        [
          {
            accountNumber: buildStructuredAccountNumber({
              accountType: "fixed_deposit",
            }),
            customer: customer._id,
            branch: customer.homeBranch || null,
            accountType: "fixed_deposit",
            accountMode: "single",
            status: "active",
            openedAt: now,
            approvedBy: req.user._id,
            approvedAt: now,
            statusReason: "Opened via Term Deposits",
            ...(nominee ? { nominee } : {}),
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      const fdNumber = buildRef("FD");
      const receiptNumber = buildRef("FDRC");
      const maturityDate = addMonths(now, parsedTenure);

      const [openingTx] = await Transaction.create(
        [
          {
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            fromAccount: null,
            toAccount: fdAccount._id,
            amount: paiseToRupees(principalPaise),
            amountPaise: principalPaise,
            currency: "INR",
            description: `Fixed Deposit opening (${fdNumber})`,
            status: "approved",
            initiatedBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: openingTx,
        postedBy: req.user._id,
        session,
      });

      const [fd] = await FixedDeposit.create(
        [
          {
            fdNumber,
            receiptNumber,
            customer: customer._id,
            account: fdAccount._id,
            principalAmount: paiseToRupees(principalPaise),
            principalPaise,
            interestRate: parsedRate,
            tenureMonths: parsedTenure,
            compoundingFrequency: calc.compoundingFrequency,
            expectedInterestPaise: calc.interestPaise,
            maturityAmount: paiseToRupees(calc.maturityAmountPaise),
            maturityAmountPaise: calc.maturityAmountPaise,
            openedAt: now,
            maturityDate,
            autoRenew: Boolean(autoRenew),
            status: "active",
            openingTransaction: openingTx._id,
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      createdFdId = fd._id;
    });

    const populated = await FixedDeposit.findById(createdFdId).populate(
      FD_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Fixed Deposit opened and posted to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Create FD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to open Fixed Deposit",
    });
  } finally {
    await session.endSession();
  }
};

export const getFixedDeposits = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );
    const { status, customerId, search } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (customerId) {
      if (!mongoose.Types.ObjectId.isValid(customerId)) {
        return res.status(400).json({ success: false, message: "Invalid customer ID" });
      }
      filter.customer = customerId;
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { fdNumber: { $regex: escaped, $options: "i" } },
        { receiptNumber: { $regex: escaped, $options: "i" } },
      ];
    }

    const [items, total] = await Promise.all([
      FixedDeposit.find(filter)
        .populate(FD_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      FixedDeposit.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get FDs error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch Fixed Deposits",
    });
  }
};

export const getFixedDepositById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid FD ID" });
    }

    const fd = await FixedDeposit.findById(req.params.id).populate(FD_POPULATE);
    if (!fd) {
      return res.status(404).json({ success: false, message: "Fixed Deposit not found" });
    }

    return res.status(200).json({ success: true, data: fd });
  } catch (error) {
    console.error("Get FD error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch FD" });
  }
};

export const closeFixedDeposit = async (req, res) => {
  const { id } = req.params;
  const { closureNotes = "" } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid FD ID" });
  }

  const session = await mongoose.startSession();

  try {
    let closedFdId = null;

    await session.withTransaction(async () => {
      const fd = await FixedDeposit.findOne({
        _id: id,
        status: "active",
      }).session(session);

      if (!fd) {
        const existing = await FixedDeposit.findById(id).session(session);
        if (!existing) throw new LedgerError("Fixed Deposit not found", 404);
        throw new LedgerError("Fixed Deposit is already closed or renewed", 409);
      }

      const fdAccount = await Account.findById(fd.account).session(session);
      if (!fdAccount || fdAccount.status !== "active") {
        throw new LedgerError("Linked FD account is not active", 400);
      }

      const now = new Date();
      const isMatured = now >= new Date(fd.maturityDate);
      let interestPaise;
      let payoutPaise;
      let penaltyRateApplied = 0;

      if (isMatured) {
        interestPaise = fd.expectedInterestPaise;
        payoutPaise = fd.maturityAmountPaise;
      } else {
        const prem = calculateFDPrematurePayout({
          principalPaise: fd.principalPaise,
          annualRatePercent: fd.interestRate,
          openedAt: fd.openedAt,
          closedAt: now,
        });
        interestPaise = prem.interestPaise;
        payoutPaise = prem.payoutPaise;
        penaltyRateApplied =
          prem.elapsedDays < FD_MIN_INTEREST_DAYS
            ? fd.interestRate
            : FD_PREMATURE_PENALTY_RATE;
      }

      await postInterestAccrual({
        account: fdAccount,
        interestPaise,
        description: `FD interest credit on ${isMatured ? "maturity" : "premature closure"} (${fd.fdNumber})`,
        postedBy: req.user._id,
        session,
      });

      const [payoutTx] = await Transaction.create(
        [
          {
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            fromAccount: fdAccount._id,
            toAccount: null,
            amount: paiseToRupees(payoutPaise),
            amountPaise: payoutPaise,
            currency: "INR",
            description: `FD payout (${fd.fdNumber})`,
            status: "approved",
            initiatedBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: payoutTx,
        postedBy: req.user._id,
        session,
      });

      fdAccount.status = "closed";
      fdAccount.updatedBy = req.user._id;
      await fdAccount.save({ session });

      fd.status = isMatured ? "matured" : "premature_closed";
      fd.closedAt = now;
      fd.payoutAmountPaise = payoutPaise;
      fd.payoutAmount = paiseToRupees(payoutPaise);
      fd.penaltyRateApplied = penaltyRateApplied;
      fd.closureNotes = String(closureNotes || "").trim().slice(0, 300);
      fd.closureTransaction = payoutTx._id;
      fd.closedBy = req.user._id;
      await fd.save({ session });

      closedFdId = fd._id;
    });

    const populated = await FixedDeposit.findById(closedFdId).populate(
      FD_POPULATE
    );

    return res.status(200).json({
      success: true,
      message: `Fixed Deposit ${populated.status === "matured" ? "matured" : "closed prematurely"} and settled`,
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Close FD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to close Fixed Deposit",
    });
  } finally {
    await session.endSession();
  }
};

export const renewFixedDeposit = async (req, res) => {
  const { id } = req.params;
  const {
    tenureMonths,
    interestRate,
    renewWithInterest = true,
  } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid FD ID" });
  }

  const session = await mongoose.startSession();

  try {
    let newFdId = null;

    await session.withTransaction(async () => {
      const oldFd = await FixedDeposit.findOne({
        _id: id,
        status: "active",
      }).session(session);

      if (!oldFd) {
        const existing = await FixedDeposit.findById(id).session(session);
        if (!existing) throw new LedgerError("Fixed Deposit not found", 404);
        throw new LedgerError("Only active Fixed Deposits can be renewed", 409);
      }

      const oldAccount = await Account.findById(oldFd.account).session(session);
      if (!oldAccount || oldAccount.status !== "active") {
        throw new LedgerError("Linked FD account is not active", 400);
      }

      const nextTenure =
        tenureMonths !== undefined
          ? Number.parseInt(tenureMonths, 10)
          : oldFd.tenureMonths;
      const nextRate =
        interestRate !== undefined ? Number(interestRate) : oldFd.interestRate;

      const now = new Date();
      const isMatured = now >= new Date(oldFd.maturityDate);
      const earnedInterestPaise = isMatured
        ? oldFd.expectedInterestPaise
        : calculateFDPrematurePayout({
            principalPaise: oldFd.principalPaise,
            annualRatePercent: oldFd.interestRate,
            openedAt: oldFd.openedAt,
            closedAt: now,
          }).interestPaise;

      await postInterestAccrual({
        account: oldAccount,
        interestPaise: earnedInterestPaise,
        description: `FD interest credit on renewal (${oldFd.fdNumber})`,
        postedBy: req.user._id,
        session,
      });

      const newPrincipalPaise = renewWithInterest
        ? oldFd.principalPaise + earnedInterestPaise
        : oldFd.principalPaise;

      let calc;
      try {
        calc = calculateFDMaturity({
          principalPaise: newPrincipalPaise,
          annualRatePercent: nextRate,
          tenureMonths: nextTenure,
        });
      } catch (err) {
        throw new LedgerError(err.message, 400);
      }

      const [newAccount] = await Account.create(
        [
          {
            accountNumber: buildStructuredAccountNumber({
              accountType: "fixed_deposit",
            }),
            customer: oldFd.customer,
            branch: oldAccount.branch || null,
            accountType: "fixed_deposit",
            accountMode: oldAccount.accountMode || "single",
            nominee: oldAccount.nominee,
            status: "active",
            openedAt: now,
            approvedBy: req.user._id,
            approvedAt: now,
            statusReason: "Renewed from matured FD",
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      const newFdNumber = buildRef("FD");
      const newReceiptNumber = buildRef("FDRC");

      const [transferTx] = await Transaction.create(
        [
          {
            referenceNumber: generateTransactionReference(),
            transactionType: "transfer",
            fromAccount: oldAccount._id,
            toAccount: newAccount._id,
            amount: paiseToRupees(newPrincipalPaise),
            amountPaise: newPrincipalPaise,
            currency: "INR",
            description: `FD renewal transfer ${oldFd.fdNumber} -> ${newFdNumber}`,
            status: "approved",
            initiatedBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: transferTx,
        postedBy: req.user._id,
        session,
      });

      // If renewing principal only and interest was earned, pay out remaining interest
      if (!renewWithInterest && earnedInterestPaise > 0) {
        const [intPayoutTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType: "withdrawal",
              fromAccount: oldAccount._id,
              toAccount: null,
              amount: paiseToRupees(earnedInterestPaise),
              amountPaise: earnedInterestPaise,
              currency: "INR",
              description: `FD renewal interest payout (${oldFd.fdNumber})`,
              status: "approved",
              initiatedBy: req.user._id,
              approvedBy: req.user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );
        await postTransactionToLedger({
          transaction: intPayoutTx,
          postedBy: req.user._id,
          session,
        });
      }

      const [newFd] = await FixedDeposit.create(
        [
          {
            fdNumber: newFdNumber,
            receiptNumber: newReceiptNumber,
            customer: oldFd.customer,
            account: newAccount._id,
            principalAmount: paiseToRupees(newPrincipalPaise),
            principalPaise: newPrincipalPaise,
            interestRate: nextRate,
            tenureMonths: nextTenure,
            compoundingFrequency: calc.compoundingFrequency,
            expectedInterestPaise: calc.interestPaise,
            maturityAmount: paiseToRupees(calc.maturityAmountPaise),
            maturityAmountPaise: calc.maturityAmountPaise,
            openedAt: now,
            maturityDate: addMonths(now, nextTenure),
            autoRenew: oldFd.autoRenew,
            status: "active",
            renewedFrom: oldFd._id,
            openingTransaction: transferTx._id,
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      oldAccount.status = "closed";
      oldAccount.updatedBy = req.user._id;
      await oldAccount.save({ session });

      oldFd.status = "renewed";
      oldFd.closedAt = now;
      oldFd.payoutAmountPaise = oldFd.principalPaise + earnedInterestPaise;
      oldFd.payoutAmount = paiseToRupees(oldFd.payoutAmountPaise);
      oldFd.renewedTo = newFd._id;
      oldFd.closureTransaction = transferTx._id;
      oldFd.closedBy = req.user._id;
      await oldFd.save({ session });

      newFdId = newFd._id;
    });

    const populated = await FixedDeposit.findById(newFdId).populate(
      FD_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Fixed Deposit renewed successfully",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Renew FD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to renew Fixed Deposit",
    });
  } finally {
    await session.endSession();
  }
};

// ===================== RECURRING DEPOSITS =====================

export const createRecurringDeposit = async (req, res) => {
  const {
    customerId,
    monthlyInstallment,
    interestRate,
    tenureMonths,
    payFirstInstallment = true,
    nominee,
  } = req.body;

  if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
    return res.status(400).json({
      success: false,
      message: "Valid customer ID is required",
    });
  }

  let monthlyInstallmentPaise;
  try {
    monthlyInstallmentPaise = rupeesToPaise(monthlyInstallment);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const parsedRate = Number(interestRate);
  const parsedTenure = Number.parseInt(tenureMonths, 10);

  let calc;
  try {
    calc = calculateRDMaturity({
      monthlyInstallmentPaise,
      annualRatePercent: parsedRate,
      tenureMonths: parsedTenure,
    });
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const session = await mongoose.startSession();

  try {
    let createdRdId = null;

    await session.withTransaction(async () => {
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

      const now = new Date();
      const [rdAccount] = await Account.create(
        [
          {
            accountNumber: buildStructuredAccountNumber({
              accountType: "recurring_deposit",
            }),
            customer: customer._id,
            branch: customer.homeBranch || null,
            accountType: "recurring_deposit",
            accountMode: "single",
            status: "active",
            openedAt: now,
            approvedBy: req.user._id,
            approvedAt: now,
            statusReason: "Opened via Term Deposits",
            ...(nominee ? { nominee } : {}),
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      const rdNumber = buildRef("RD");
      const receiptNumber = buildRef("RDRC");

      const installments = [];
      for (let i = 1; i <= parsedTenure; i += 1) {
        installments.push({
          installmentNumber: i,
          dueDate: addMonths(now, i - 1),
          amountPaise: monthlyInstallmentPaise,
          status: "pending",
        });
      }

      if (payFirstInstallment) {
        const [firstTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType: "deposit",
              fromAccount: null,
              toAccount: rdAccount._id,
              amount: paiseToRupees(monthlyInstallmentPaise),
              amountPaise: monthlyInstallmentPaise,
              currency: "INR",
              description: `RD Installment #1 (${rdNumber})`,
              status: "approved",
              initiatedBy: req.user._id,
              approvedBy: req.user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await postTransactionToLedger({
          transaction: firstTx,
          postedBy: req.user._id,
          session,
        });

        installments[0].status = "paid";
        installments[0].paidAt = now;
        installments[0].paidBy = req.user._id;
        installments[0].transaction = firstTx._id;
        installments[0].receiptNumber = buildRef("RDIR");
      }

      const [rd] = await RecurringDeposit.create(
        [
          {
            rdNumber,
            receiptNumber,
            customer: customer._id,
            account: rdAccount._id,
            monthlyInstallment: paiseToRupees(monthlyInstallmentPaise),
            monthlyInstallmentPaise,
            interestRate: parsedRate,
            tenureMonths: parsedTenure,
            expectedInterestPaise: calc.interestPaise,
            maturityAmount: paiseToRupees(calc.maturityAmountPaise),
            maturityAmountPaise: calc.maturityAmountPaise,
            openedAt: now,
            maturityDate: addMonths(now, parsedTenure),
            installments,
            status: "active",
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      createdRdId = rd._id;
    });

    const populated = await RecurringDeposit.findById(createdRdId).populate(
      RD_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Recurring Deposit opened successfully",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Create RD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to open Recurring Deposit",
    });
  } finally {
    await session.endSession();
  }
};

export const getRecurringDeposits = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );
    const { status, customerId, search } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (customerId) {
      if (!mongoose.Types.ObjectId.isValid(customerId)) {
        return res.status(400).json({ success: false, message: "Invalid customer ID" });
      }
      filter.customer = customerId;
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { rdNumber: { $regex: escaped, $options: "i" } },
        { receiptNumber: { $regex: escaped, $options: "i" } },
      ];
    }

    const [items, total] = await Promise.all([
      RecurringDeposit.find(filter)
        .populate(RD_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      RecurringDeposit.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: items,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get RDs error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch Recurring Deposits",
    });
  }
};

export const getRecurringDepositById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid RD ID" });
    }

    const rd = await RecurringDeposit.findById(req.params.id).populate(
      RD_POPULATE
    );
    if (!rd) {
      return res.status(404).json({ success: false, message: "Recurring Deposit not found" });
    }

    return res.status(200).json({ success: true, data: rd });
  } catch (error) {
    console.error("Get RD error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch RD" });
  }
};

export const payRDInstallment = async (req, res) => {
  const { id, installmentNumber } = req.params;
  const num = Number.parseInt(installmentNumber, 10);

  if (!mongoose.Types.ObjectId.isValid(id) || !Number.isInteger(num) || num < 1) {
    return res.status(400).json({
      success: false,
      message: "Valid RD ID and installment number are required",
    });
  }

  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const rd = await RecurringDeposit.findOne({
        _id: id,
        status: "active",
      }).session(session);

      if (!rd) {
        const existing = await RecurringDeposit.findById(id).session(session);
        if (!existing) throw new LedgerError("Recurring Deposit not found", 404);
        throw new LedgerError("Recurring Deposit is closed", 409);
      }

      const inst = rd.installments.find((i) => i.installmentNumber === num);
      if (!inst) {
        throw new LedgerError("Installment not found", 404);
      }
      if (inst.status === "paid") {
        throw new LedgerError("Installment has already been paid", 409);
      }

      const now = new Date();
      const [tx] = await Transaction.create(
        [
          {
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            fromAccount: null,
            toAccount: rd.account,
            amount: paiseToRupees(inst.amountPaise),
            amountPaise: inst.amountPaise,
            currency: "INR",
            description: `RD Installment #${num} (${rd.rdNumber})`,
            status: "approved",
            initiatedBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: tx,
        postedBy: req.user._id,
        session,
      });

      inst.status = "paid";
      inst.paidAt = now;
      inst.paidBy = req.user._id;
      inst.transaction = tx._id;
      inst.receiptNumber = buildRef("RDIR");

      await rd.save({ session });
    });

    const populated = await RecurringDeposit.findById(id).populate(RD_POPULATE);

    return res.status(200).json({
      success: true,
      message: `Installment #${num} paid and posted to ledger`,
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Pay RD installment error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record RD installment",
    });
  } finally {
    await session.endSession();
  }
};

export const markMissedRDInstallments = async (req, res) => {
  try {
    const { id } = req.params;
    const { installmentNumber } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid RD ID" });
    }

    const rd = await RecurringDeposit.findById(id);
    if (!rd) {
      return res.status(404).json({ success: false, message: "Recurring Deposit not found" });
    }
    if (rd.status !== "active") {
      return res.status(409).json({ success: false, message: "Recurring Deposit is closed" });
    }

    const now = new Date();
    let updatedCount = 0;

    for (const inst of rd.installments) {
      if (installmentNumber !== undefined) {
        if (
          inst.installmentNumber === Number(installmentNumber) &&
          inst.status === "pending"
        ) {
          inst.status = "missed";
          updatedCount += 1;
        }
      } else if (inst.status === "pending" && new Date(inst.dueDate) < now) {
        inst.status = "missed";
        updatedCount += 1;
      }
    }

    await rd.save();
    const populated = await RecurringDeposit.findById(id).populate(RD_POPULATE);

    return res.status(200).json({
      success: true,
      message: `Marked ${updatedCount} installment(s) as missed`,
      data: populated,
    });
  } catch (error) {
    console.error("Mark missed RD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update RD installments",
    });
  }
};

export const closeRecurringDeposit = async (req, res) => {
  const { id } = req.params;
  const { closureNotes = "" } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid RD ID" });
  }

  const session = await mongoose.startSession();

  try {
    let closedRdId = null;

    await session.withTransaction(async () => {
      const rd = await RecurringDeposit.findOne({
        _id: id,
        status: "active",
      }).session(session);

      if (!rd) {
        const existing = await RecurringDeposit.findById(id).session(session);
        if (!existing) throw new LedgerError("Recurring Deposit not found", 404);
        throw new LedgerError("Recurring Deposit is already closed", 409);
      }

      const rdAccount = await Account.findById(rd.account).session(session);
      if (!rdAccount || rdAccount.status !== "active") {
        throw new LedgerError("Linked RD account is not active", 400);
      }

      const paidPrincipalPaise = await getAccountBalancePaise(
        rdAccount._id,
        session
      );
      const allPaid = rd.installments.every((i) => i.status === "paid");
      const now = new Date();
      const isFullMaturity = allPaid && now >= new Date(rd.maturityDate);

      let interestPaise = 0;
      if (isFullMaturity) {
        interestPaise = rd.expectedInterestPaise;
      } else if (paidPrincipalPaise > 0) {
        interestPaise = calculateFDPrematurePayout({
          principalPaise: paidPrincipalPaise,
          annualRatePercent: rd.interestRate,
          openedAt: rd.openedAt,
          closedAt: now,
        }).interestPaise;
      }

      const payoutPaise = paidPrincipalPaise + interestPaise;

      await postInterestAccrual({
        account: rdAccount,
        interestPaise,
        description: `RD interest credit on ${isFullMaturity ? "maturity" : "closure"} (${rd.rdNumber})`,
        postedBy: req.user._id,
        session,
      });

      let payoutTxId = null;
      if (payoutPaise > 0) {
        const [payoutTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType: "withdrawal",
              fromAccount: rdAccount._id,
              toAccount: null,
              amount: paiseToRupees(payoutPaise),
              amountPaise: payoutPaise,
              currency: "INR",
              description: `RD payout (${rd.rdNumber})`,
              status: "approved",
              initiatedBy: req.user._id,
              approvedBy: req.user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await postTransactionToLedger({
          transaction: payoutTx,
          postedBy: req.user._id,
          session,
        });
        payoutTxId = payoutTx._id;
      }

      rdAccount.status = "closed";
      rdAccount.updatedBy = req.user._id;
      await rdAccount.save({ session });

      rd.status = isFullMaturity ? "matured" : "premature_closed";
      rd.closedAt = now;
      rd.payoutAmountPaise = payoutPaise;
      rd.payoutAmount = paiseToRupees(payoutPaise);
      rd.closureNotes = String(closureNotes || "").trim().slice(0, 300);
      rd.closureTransaction = payoutTxId;
      rd.closedBy = req.user._id;
      await rd.save({ session });

      closedRdId = rd._id;
    });

    const populated = await RecurringDeposit.findById(closedRdId).populate(
      RD_POPULATE
    );

    return res.status(200).json({
      success: true,
      message: `Recurring Deposit ${populated.status === "matured" ? "matured" : "closed"} and settled`,
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Close RD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to close Recurring Deposit",
    });
  } finally {
    await session.endSession();
  }
};
