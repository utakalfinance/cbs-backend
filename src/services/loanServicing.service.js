import mongoose from "mongoose";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import { LedgerError } from "./ledger.service.js";
import {
  calculateForeclosureQuote,
  calculateLatePenaltyPaise,
  recalculateScheduleAfterPrepayment,
} from "./loanCalc.service.js";
import { runLoanEodJob } from "./loanEod.service.js";
import {
  LOAN_POPULATE,
  postLoanCollectionAccounting,
  refreshLoanDpdState,
} from "./loanHelpers.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";
import { notifyLoanEvent } from "./productNotification.service.js";

const parseIdempotencyKey = (headerKey, bodyKey) => {
  const raw = headerKey ?? bodyKey;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  return String(raw).trim();
};

export const markOverdueEmis = async ({ id, installmentNumber }) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }

  const loan = await Loan.findById(id);
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }
  if (loan.status !== "disbursed") {
    throw new LedgerError("Loan is not active/disbursed", 409);
  }

  const now = new Date();
  let updatedCount = 0;

  for (const inst of loan.emiSchedule) {
    if (inst.status === "paid") continue;

    const targeted =
      installmentNumber !== undefined &&
      inst.installmentNumber === Number(installmentNumber);
    const pastDue = installmentNumber === undefined && new Date(inst.dueDate) < now;

    if (targeted || pastDue) {
      inst.status = "overdue";
      const refDue =
        new Date(inst.dueDate) < now
          ? inst.dueDate
          : new Date(now.getTime() - 15 * 86400000);
      inst.penaltyPaise = calculateLatePenaltyPaise({
        overdueAmountPaise: inst.emiPaise,
        dueDate: refDue,
        asOfDate: now,
        penaltyRatePercentPerMonth: loan.latePenaltyRatePerMonth,
      });
      updatedCount += 1;
    }
  }

  refreshLoanDpdState(loan, now, true);
  await loan.save();
  const populated = await Loan.findById(id).populate(LOAN_POPULATE);

  return { updatedCount, data: populated };
};

export const repayEmiInstallment = async ({
  id,
  installmentNumber,
  paymentMode = "cash",
  idempotencyHeader,
  idempotencyBody,
  userId,
}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    throw new LedgerError("Invalid payment mode", 400);
  }

  const idempotencyKey = parseIdempotencyKey(idempotencyHeader, idempotencyBody);
  if (idempotencyKey) {
    const existingRepay = await LoanRepayment.findOne({ idempotencyKey });
    if (existingRepay) {
      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Repayment already recorded",
        data: existingRepay,
      };
    }
  }

  const session = await mongoose.startSession();
  try {
    let repaymentDoc = null;
    let updatedLoanId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({ _id: id, status: "disbursed" }).session(
        session
      );

      if (!loan) {
        const existing = await Loan.findById(id).session(session);
        if (!existing) throw new LedgerError("Loan not found", 404);
        throw new LedgerError("Loan is not in disbursed status", 409);
      }

      const inst = installmentNumber
        ? loan.emiSchedule.find(
            (i) => i.installmentNumber === Number(installmentNumber)
          )
        : loan.emiSchedule.find((i) => i.status !== "paid");

      if (!inst) {
        throw new LedgerError("No pending EMI installment found", 404);
      }
      if (inst.status === "paid") {
        throw new LedgerError("This installment has already been paid", 409);
      }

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

      const { debitTxId, journalDoc } = await postLoanCollectionAccounting({
        loan,
        paymentMode,
        totalDuePaise,
        principalPaidPaise,
        interestPaidPaise,
        feeOrPenaltyPaise: penaltyPaidPaise,
        description: `Loan EMI #${inst.installmentNumber} repayment (${loan.loanNumber})`,
        narration: `Loan EMI #${inst.installmentNumber} repayment (${loan.loanNumber})`,
        debitLineDescription: `EMI #${inst.installmentNumber} collection (${loan.loanNumber})`,
        principalLineDescription: `Principal repayment (${loan.loanNumber})`,
        feeLineDescription: `Late payment penalty (${loan.loanNumber})`,
        insufficientBalanceMessage:
          "Insufficient customer account balance for EMI repayment",
        notLinkedMessage: "No linked customer account for account debit repayment",
        userId,
        now,
        session,
      });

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

      const [repay] = await LoanRepayment.create(
        [
          {
            receiptNumber: generateReferenceCode("LRCP", 3),
            loan: loan._id,
            customer: loan.customer,
            installmentNumber: inst.installmentNumber,
            repaymentType: "emi",
            paymentMode,
            amount: paiseToRupees(totalDuePaise),
            amountPaise: totalDuePaise,
            penaltyPaidPaise,
            interestPaidPaise,
            principalPaidPaise,
            transaction: debitTxId,
            journalEntry: journalDoc?._id || null,
            collectedBy: userId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoanId = loan._id;
    });

    notifyLoanEvent({
      loanId: updatedLoanId,
      event: "loan_emi_paid",
      repaymentId: repaymentDoc?._id || null,
    });

    const populatedLoan = await Loan.findById(updatedLoanId).populate(LOAN_POPULATE);
    return {
      statusCode: 201,
      idempotentReplay: false,
      message: "Loan EMI repayment posted successfully",
      data: { repayment: repaymentDoc, loan: populatedLoan },
    };
  } finally {
    await session.endSession();
  }
};

export const listLoanRepayments = async (loanId) => {
  if (!mongoose.Types.ObjectId.isValid(loanId)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  return LoanRepayment.find({ loan: loanId })
    .populate("collectedBy", "name employeeId")
    .sort({ createdAt: -1 });
};

export const buildForeclosureQuote = async ({ id, waiveFeeQuery, userRole }) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }

  const loan = await Loan.findById(id).populate(
    "loanProduct",
    "foreclosureChargePercent"
  );
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }
  if (loan.status !== "disbursed") {
    throw new LedgerError(
      "Foreclosure quote is only available for active disbursed loans",
      409
    );
  }

  const canWaive = (ROLE_PERMISSIONS[userRole] || []).includes(
    PERMISSIONS.LOAN_APPROVE
  );
  const waiveForeclosureFee = Boolean(waiveFeeQuery === "true" && canWaive);

  const quote = calculateForeclosureQuote({
    loan,
    foreclosureChargePercent:
      loan.foreclosureChargePercent ??
      loan.loanProduct?.foreclosureChargePercent ??
      2.0,
    waiveForeclosureFee,
  });

  return {
    ...quote,
    outstandingPrincipal: paiseToRupees(quote.outstandingPrincipalPaise),
    accruedInterest: paiseToRupees(quote.accruedInterestPaise),
    unpaidPenalty: paiseToRupees(quote.unpaidPenaltyPaise),
    foreclosureCharge: paiseToRupees(quote.foreclosureChargePaise),
    totalPayable: paiseToRupees(quote.totalPayablePaise),
    canWaiveFee: canWaive,
  };
};

export const applyPartPrepayment = async ({
  id,
  amount,
  paymentMode = "cash",
  mode = "reduce_tenure",
  idempotencyHeader,
  idempotencyBody,
  userId,
}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    throw new LedgerError("Invalid payment mode", 400);
  }
  if (!["reduce_tenure", "reduce_emi"].includes(mode)) {
    throw new LedgerError("Invalid prepayment recalculation mode", 400);
  }

  let prepaymentPaise;
  try {
    prepaymentPaise = rupeesToPaise(amount);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }

  const idempotencyKey = parseIdempotencyKey(idempotencyHeader, idempotencyBody);
  if (idempotencyKey) {
    const existing = await LoanRepayment.findOne({ idempotencyKey });
    if (existing) {
      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Part-prepayment already recorded",
        data: existing,
      };
    }
  }

  const session = await mongoose.startSession();
  try {
    let repaymentDoc = null;
    let updatedLoanId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({ _id: id, status: "disbursed" }).session(
        session
      );
      if (!loan) {
        const exists = await Loan.findById(id).session(session);
        if (!exists) throw new LedgerError("Loan not found", 404);
        throw new LedgerError("Loan is not active/disbursed", 409);
      }

      if (prepaymentPaise >= loan.outstandingPrincipalPaise) {
        throw new LedgerError(
          "Prepayment meets or exceeds outstanding principal; use Foreclosure to close the loan",
          400
        );
      }

      const recalc = recalculateScheduleAfterPrepayment({
        loan,
        prepaymentPaise,
        mode,
        asOfDate: now,
      });

      const { debitTxId, journalDoc } = await postLoanCollectionAccounting({
        loan,
        paymentMode,
        totalDuePaise: prepaymentPaise,
        principalPaidPaise: prepaymentPaise,
        interestPaidPaise: 0,
        feeOrPenaltyPaise: 0,
        description: `Loan part-prepayment (${loan.loanNumber})`,
        narration: `Loan part-prepayment (${loan.loanNumber}) - ${mode}`,
        userId,
        now,
        session,
      });

      loan.outstandingPrincipalPaise -= prepaymentPaise;
      loan.outstandingPrincipal = paiseToRupees(loan.outstandingPrincipalPaise);
      loan.prepaidPrincipalPaise = (loan.prepaidPrincipalPaise || 0) + prepaymentPaise;
      loan.totalRepaidPaise += prepaymentPaise;
      loan.emiPaise = recalc.newEmiPaise;
      loan.emiAmount = paiseToRupees(recalc.newEmiPaise);
      loan.emiSchedule = recalc.newSchedule;
      await loan.save({ session });

      const [repay] = await LoanRepayment.create(
        [
          {
            receiptNumber: generateReferenceCode("LPRE", 3),
            loan: loan._id,
            customer: loan.customer,
            installmentNumber: 0,
            repaymentType: "part_prepayment",
            paymentMode,
            amount: paiseToRupees(prepaymentPaise),
            amountPaise: prepaymentPaise,
            penaltyPaidPaise: 0,
            interestPaidPaise: 0,
            principalPaidPaise: prepaymentPaise,
            feePaidPaise: 0,
            transaction: debitTxId,
            journalEntry: journalDoc?._id || null,
            collectedBy: userId,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoanId = loan._id;
    });

    notifyLoanEvent({
      loanId: updatedLoanId,
      event: "loan_prepayment",
      repaymentId: repaymentDoc?._id || null,
    });

    const populatedLoan = await Loan.findById(updatedLoanId).populate(LOAN_POPULATE);
    return {
      statusCode: 201,
      idempotentReplay: false,
      message: "Part-prepayment applied and EMI schedule recalculated",
      data: { repayment: repaymentDoc, loan: populatedLoan },
    };
  } finally {
    await session.endSession();
  }
};

export const applyForeclosure = async ({
  id,
  paymentMode = "cash",
  waiveFee = false,
  idempotencyHeader,
  idempotencyBody,
  user,
}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    throw new LedgerError("Invalid payment mode", 400);
  }

  const canWaive = (ROLE_PERMISSIONS[user?.role] || []).includes(
    PERMISSIONS.LOAN_APPROVE
  );
  if (waiveFee && !canWaive) {
    throw new LedgerError("Only loan approvers can waive foreclosure charges", 403);
  }

  const idempotencyKey = parseIdempotencyKey(idempotencyHeader, idempotencyBody);
  if (idempotencyKey) {
    const existing = await LoanRepayment.findOne({ idempotencyKey });
    if (existing) {
      return {
        statusCode: 200,
        idempotentReplay: true,
        message: "Loan foreclosure already posted",
        data: existing,
      };
    }
  }

  const session = await mongoose.startSession();
  try {
    let repaymentDoc = null;
    let updatedLoanId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({ _id: id, status: "disbursed" })
        .populate("loanProduct", "foreclosureChargePercent")
        .session(session);

      if (!loan) {
        const exists = await Loan.findById(id).session(session);
        if (!exists) throw new LedgerError("Loan not found", 404);
        throw new LedgerError("Only active disbursed loans can be foreclosed", 409);
      }

      const quote = calculateForeclosureQuote({
        loan,
        asOfDate: now,
        foreclosureChargePercent:
          loan.foreclosureChargePercent ??
          loan.loanProduct?.foreclosureChargePercent ??
          2.0,
        waiveForeclosureFee: Boolean(waiveFee && canWaive),
      });

      const feeAndPenalty = quote.unpaidPenaltyPaise + quote.foreclosureChargePaise;

      const { debitTxId, journalDoc } = await postLoanCollectionAccounting({
        loan,
        paymentMode,
        totalDuePaise: quote.totalPayablePaise,
        principalPaidPaise: quote.outstandingPrincipalPaise,
        interestPaidPaise: quote.accruedInterestPaise,
        feeOrPenaltyPaise: feeAndPenalty,
        description: `Loan foreclosure settlement (${loan.loanNumber})`,
        narration: `Loan foreclosure (${loan.loanNumber})`,
        userId: user._id,
        now,
        session,
      });

      for (const inst of loan.emiSchedule) {
        if (inst.status !== "paid") {
          inst.status = "paid";
          inst.paidAt = now;
        }
      }

      loan.outstandingPrincipalPaise = 0;
      loan.outstandingPrincipal = 0;
      loan.totalRepaidPaise += quote.totalPayablePaise;
      loan.totalPenaltyPaidPaise += quote.unpaidPenaltyPaise;
      loan.foreclosureChargePaise = quote.foreclosureChargePaise;
      loan.status = "closed";
      loan.closureType = "foreclosure";
      loan.closedAt = now;
      loan.closedBy = user._id;
      loan.dpd = 0;
      loan.assetClassification = "standard";
      loan.npaMarkedAt = null;
      await loan.save({ session });

      const [repay] = await LoanRepayment.create(
        [
          {
            receiptNumber: generateReferenceCode("LFRC", 3),
            loan: loan._id,
            customer: loan.customer,
            installmentNumber: 0,
            repaymentType: "foreclosure",
            paymentMode,
            amount: paiseToRupees(quote.totalPayablePaise),
            amountPaise: quote.totalPayablePaise,
            penaltyPaidPaise: quote.unpaidPenaltyPaise,
            interestPaidPaise: quote.accruedInterestPaise,
            principalPaidPaise: quote.outstandingPrincipalPaise,
            feePaidPaise: quote.foreclosureChargePaise,
            transaction: debitTxId,
            journalEntry: journalDoc?._id || null,
            collectedBy: user._id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoanId = loan._id;
    });

    notifyLoanEvent({
      loanId: updatedLoanId,
      event: "loan_foreclosed",
      repaymentId: repaymentDoc?._id || null,
    });

    const populatedLoan = await Loan.findById(updatedLoanId).populate(LOAN_POPULATE);
    return {
      statusCode: 201,
      idempotentReplay: false,
      message: "Loan foreclosed and closed successfully",
      data: { repayment: repaymentDoc, loan: populatedLoan },
    };
  } finally {
    await session.endSession();
  }
};

export const updateAutoDebitSetting = async ({ id, enabled }) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }

  const loan = await Loan.findById(id);
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }
  if (["rejected", "closed"].includes(loan.status)) {
    throw new LedgerError(
      "Cannot modify Standing Instruction on closed or rejected loans",
      409
    );
  }

  const nextEnabled =
    typeof enabled === "boolean" ? enabled : !loan.autoDebitEnabled;

  if (nextEnabled && !loan.disbursementAccount) {
    throw new LedgerError(
      "Link a customer savings account before enabling SI Auto-Debit",
      400
    );
  }

  loan.autoDebitEnabled = nextEnabled;
  await loan.save();

  const populated = await Loan.findById(id).populate(LOAN_POPULATE);
  return { nextEnabled, data: populated };
};

export const executeManualLoanEod = async (userId) => {
  const result = await runLoanEodJob({ triggeredByUserId: userId });
  if (result.alreadyRunning) {
    throw new LedgerError("Loan EOD job is already running", 409);
  }
  return result;
};
