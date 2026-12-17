import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import GLAccount from "../models/GLAccount.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "./gl.service.js";
import { getAccountBalancePaise } from "./ledger.service.js";
import { scheduleTransactionAlertEmails } from "./transactionNotification.service.js";
import { notifyLoanEvent } from "./productNotification.service.js";
import { runDueReminderEodJob } from "./dueReminderEod.service.js";
import {
  calculateLatePenaltyPaise,
  classifyLoanDpdAndAsset,
} from "./loanCalc.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees } from "../utils/money.js";

const buildReceiptCode = (prefix) =>
  `${prefix}${Date.now()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

let eodRunning = false;

const loadGlMapForAutoDebit = async (session) => {
  const codes = ["2001", "1003", "4002", "4003"];
  const docs = await GLAccount.find({
    accountCode: { $in: codes },
    status: "active",
  }).session(session);
  if (docs.length !== codes.length) return null;
  return new Map(docs.map((d) => [d.accountCode, d._id]));
};

const attemptAutoDebitForLoan = async ({ loanId, triggeredByUserId, now }) => {
  const session = await mongoose.startSession();
  let outcome = { status: "skipped", paidCount: 0, failureReason: "" };

  try {
    await session.withTransaction(async () => {
      const loan = await Loan.findOne({
        _id: loanId,
        status: "disbursed",
        autoDebitEnabled: true,
      }).session(session);

      if (!loan || !loan.disbursementAccount) {
        return;
      }

      const dueInstallments = (loan.emiSchedule || []).filter(
        (i) => i.status !== "paid" && new Date(i.dueDate) <= now
      );
      if (dueInstallments.length === 0) {
        return;
      }

      const debitAccount = await Account.findOne({
        _id: loan.disbursementAccount,
        status: "active",
      }).session(session);

      if (!debitAccount) {
        outcome = {
          status: "account_inactive",
          paidCount: 0,
          failureReason: "Linked savings account is not active",
        };
        return;
      }

      const inst = dueInstallments[0];
      let penaltyPaidPaise = inst.penaltyPaise || 0;
      if (penaltyPaidPaise === 0 && new Date(inst.dueDate) < now) {
        penaltyPaidPaise = calculateLatePenaltyPaise({
          overdueAmountPaise: inst.emiPaise,
          dueDate: inst.dueDate,
          asOfDate: now,
          penaltyRatePercentPerMonth: loan.latePenaltyRatePerMonth,
        });
      }

      const interestPaidPaise = inst.interestPaise;
      const principalPaidPaise = inst.principalPaise;
      const totalDuePaise =
        penaltyPaidPaise + interestPaidPaise + principalPaidPaise;

      const availablePaise = await getAccountBalancePaise(
        debitAccount._id,
        session
      );
      if (availablePaise < totalDuePaise) {
        outcome = {
          status: "insufficient_funds",
          paidCount: 0,
          failureReason: `Insufficient balance for EMI #${inst.installmentNumber} (Need ₹${paiseToRupees(totalDuePaise)})`,
        };
        return;
      }

      const collectorId =
        triggeredByUserId || loan.disbursedBy || loan.appliedBy;

      const [tx] = await Transaction.create(
        [
          {
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            fromAccount: debitAccount._id,
            toAccount: null,
            amount: paiseToRupees(totalDuePaise),
            amountPaise: totalDuePaise,
            currency: "INR",
            description: `SI Auto-Debit EMI #${inst.installmentNumber} (${loan.loanNumber})`,
            status: "approved",
            initiatedBy: collectorId,
            approvedBy: collectorId,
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
            account: debitAccount._id,
            entryType: "debit",
            amountPaise: totalDuePaise,
            currency: "INR",
            postedBy: collectorId,
            postedAt: now,
          },
        ],
        { session }
      );

      scheduleTransactionAlertEmails(tx._id, session);

      const glMap = await loadGlMapForAutoDebit(session);
      let journalDoc = null;
      if (glMap) {
        const lines = [
          {
            glAccount: glMap.get("2001"),
            entryType: "debit",
            amountPaise: totalDuePaise,
            description: `SI Auto-Debit EMI #${inst.installmentNumber} (${loan.loanNumber})`,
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
          narration: `SI Auto-Debit EMI #${inst.installmentNumber} (${loan.loanNumber})`,
          lines,
          postedBy: collectorId,
          sourceModule: "transaction",
          referenceId: tx._id,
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
      loan.autoDebitLastAttemptAt = now;
      loan.autoDebitLastStatus = "success";
      loan.autoDebitFailureCount = 0;
      loan.autoDebitLastFailureReason = "";

      if (loan.outstandingPrincipalPaise === 0) {
        loan.status = "closed";
        loan.closureType = "normal";
        loan.closedAt = now;
        loan.closedBy = collectorId;
      }

      await loan.save({ session });

      const [createdRepay] = await LoanRepayment.create(
        [
          {
            receiptNumber: buildReceiptCode("LSI"),
            loan: loan._id,
            customer: loan.customer,
            installmentNumber: inst.installmentNumber,
            repaymentType: "emi",
            paymentMode: "auto_debit",
            amount: paiseToRupees(totalDuePaise),
            amountPaise: totalDuePaise,
            penaltyPaidPaise,
            interestPaidPaise,
            principalPaidPaise,
            transaction: tx._id,
            journalEntry: journalDoc?._id || null,
            collectedBy: collectorId,
          },
        ],
        { session }
      );

      outcome = {
        status: "success",
        paidCount: 1,
        failureReason: "",
        repaymentId: createdRepay?._id || null,
      };
    });

    if (outcome.status === "success") {
      notifyLoanEvent({
        loanId,
        event: "loan_emi_paid",
        repaymentId: outcome.repaymentId,
      });
    }

    if (
      outcome.status === "insufficient_funds" ||
      outcome.status === "account_inactive"
    ) {
      await Loan.updateOne(
        { _id: loanId },
        {
          $set: {
            autoDebitLastAttemptAt: now,
            autoDebitLastStatus: outcome.status,
            autoDebitLastFailureReason: outcome.failureReason,
          },
          $inc: { autoDebitFailureCount: 1 },
        }
      );
    }
  } catch (err) {
    outcome = {
      status: "error",
      paidCount: 0,
      failureReason: err.message || "Auto-debit failed",
    };
    await Loan.updateOne(
      { _id: loanId },
      {
        $set: {
          autoDebitLastAttemptAt: now,
          autoDebitLastStatus: "error",
          autoDebitLastFailureReason: outcome.failureReason.slice(0, 250),
        },
        $inc: { autoDebitFailureCount: 1 },
      }
    ).catch(() => {});
  } finally {
    await session.endSession();
  }

  return outcome;
};

/**
 * Runs Loan EOD across active disbursed loans:
 * 1) Attempts Standing Instruction (SI) auto-debits for due EMIs
 * 2) Marks overdue EMIs & assesses penalties
 * 3) Updates DPD and RBI IRAC classification (Standard / SMA-0/1/2 / NPA)
 */
export const runLoanEodJob = async ({
  triggeredByUserId = null,
  asOfDate = new Date(),
} = {}) => {
  if (eodRunning) {
    return { alreadyRunning: true };
  }

  eodRunning = true;
  const now = new Date(asOfDate);
  const summary = {
    processedLoans: 0,
    autoDebitsSucceeded: 0,
    autoDebitsFailed: 0,
    overdueInstallmentsMarked: 0,
    smaLoans: 0,
    npaLoans: 0,
    ranAt: now.toISOString(),
  };

  try {
    const activeLoans = await Loan.find({ status: "disbursed" }).select(
      "_id autoDebitEnabled disbursementAccount"
    );

    for (const row of activeLoans) {
      if (row.autoDebitEnabled && row.disbursementAccount) {
        const res = await attemptAutoDebitForLoan({
          loanId: row._id,
          triggeredByUserId,
          now,
        });
        if (res.status === "success") {
          summary.autoDebitsSucceeded += res.paidCount;
        } else if (
          ["insufficient_funds", "account_inactive", "error"].includes(
            res.status
          )
        ) {
          summary.autoDebitsFailed += 1;
        }
      }

      const loan = await Loan.findById(row._id);
      if (!loan || loan.status !== "disbursed") continue;

      summary.processedLoans += 1;

      for (const inst of loan.emiSchedule) {
        if (inst.status === "paid") continue;
        if (new Date(inst.dueDate) < now) {
          if (inst.status !== "overdue") {
            inst.status = "overdue";
            summary.overdueInstallmentsMarked += 1;
          }
          inst.penaltyPaise = calculateLatePenaltyPaise({
            overdueAmountPaise: inst.emiPaise,
            dueDate: inst.dueDate,
            asOfDate: now,
            penaltyRatePercentPerMonth: loan.latePenaltyRatePerMonth,
          });
        }
      }

      const dpdInfo = classifyLoanDpdAndAsset({
        emiSchedule: loan.emiSchedule,
        asOfDate: now,
      });

      loan.dpd = dpdInfo.dpd;
      loan.assetClassification = dpdInfo.assetClassification;
      loan.lastEodEvaluatedAt = now;
      if (dpdInfo.isNpa && !loan.npaMarkedAt) {
        loan.npaMarkedAt = now;
      } else if (!dpdInfo.isNpa && loan.npaMarkedAt) {
        loan.npaMarkedAt = null;
      }

      if (["sma_0", "sma_1", "sma_2"].includes(dpdInfo.assetClassification)) {
        summary.smaLoans += 1;
      } else if (dpdInfo.assetClassification === "npa") {
        summary.npaLoans += 1;
      }

      await loan.save();
    }

    try {
      summary.reminders = await runDueReminderEodJob({ asOfDate: now });
    } catch (reminderErr) {
      console.error("Due-date reminder EOD pass failed:", reminderErr.message);
      summary.reminders = {
        loanEmiSent: 0,
        rdInstallmentSent: 0,
        fdMaturitySent: 0,
        totalSent: 0,
        error: reminderErr.message,
      };
    }
  } finally {
    eodRunning = false;
  }

  return summary;
};

let schedulerStarted = false;

export const startLoanEodScheduler = () => {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  const startupTimer = setTimeout(() => {
    runLoanEodJob().catch((err) =>
      console.error("Loan EOD startup run failed:", err)
    );
  }, 5000);
  startupTimer.unref?.();

  const interval = setInterval(() => {
    runLoanEodJob().catch((err) =>
      console.error("Loan EOD scheduled run failed:", err)
    );
  }, SIX_HOURS_MS);
  interval.unref?.();
};
