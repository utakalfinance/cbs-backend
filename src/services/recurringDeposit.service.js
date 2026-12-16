import mongoose from "mongoose";
import RecurringDeposit from "../models/RecurringDeposit.js";
import { getAccountBalancePaise, LedgerError } from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import {
  addMonths,
  calculateFDPrematurePayout,
  calculateRDMaturity,
} from "./termDepositCalc.service.js";
import {
  assertEligibleTermDepositCustomer,
  createAndPostTermDepositTx,
  findActiveTermDepositAndAccount,
  listTermDeposits,
  openTermDepositAccount,
  parseRupeesToPaise,
  postInterestAccrual,
  RD_POPULATE,
  runInSession,
} from "./termDepositHelpers.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { paiseToRupees } from "../utils/money.js";
import { notifyRdEvent } from "./productNotification.service.js";

const computeRDMaturity = (params) => {
  try {
    return calculateRDMaturity(params);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

export const createRecurringDepositForUser = async ({ body, userId }) => {
  const {
    customerId,
    monthlyInstallment,
    interestRate,
    tenureMonths,
    payFirstInstallment = true,
    nominee,
  } = body;

  assertValidObjectId(customerId, "Valid customer ID is required");

  const monthlyInstallmentPaise = parseRupeesToPaise(monthlyInstallment);
  const parsedRate = Number(interestRate);
  const parsedTenure = Number.parseInt(tenureMonths, 10);

  const calc = computeRDMaturity({
    monthlyInstallmentPaise,
    annualRatePercent: parsedRate,
    tenureMonths: parsedTenure,
  });

  let createdRdId = null;

  await runInSession(async (session) => {
    const customer = await assertEligibleTermDepositCustomer(customerId, session);
    const now = new Date();

    const rdAccount = await openTermDepositAccount({
      customerId: customer._id,
      branch: customer.homeBranch,
      accountType: "recurring_deposit",
      nominee,
      userId,
      now,
      session,
    });

    const rdNumber = generateReferenceCode("RD", 3);
    const receiptNumber = generateReferenceCode("RDRC", 3);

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
      const firstTx = await createAndPostTermDepositTx({
        transactionType: "deposit",
        toAccount: rdAccount._id,
        amountPaise: monthlyInstallmentPaise,
        description: `RD Installment #1 (${rdNumber})`,
        userId,
        now,
        session,
      });

      installments[0].status = "paid";
      installments[0].paidAt = now;
      installments[0].paidBy = userId;
      installments[0].transaction = firstTx._id;
      installments[0].receiptNumber = generateReferenceCode("RDIR", 3);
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
          createdBy: userId,
        },
      ],
      { session }
    );

    createdRdId = rd._id;
  });

  notifyRdEvent({ rdId: createdRdId, event: "rd_opened" });
  return RecurringDeposit.findById(createdRdId).populate(RD_POPULATE);
};

export const listRecurringDeposits = (query) =>
  listTermDeposits({
    Model: RecurringDeposit,
    populate: RD_POPULATE,
    numberField: "rdNumber",
    query,
  });

export const fetchRecurringDepositById = async (id) => {
  assertValidObjectId(id, "Invalid RD ID");

  const rd = await RecurringDeposit.findById(id).populate(RD_POPULATE);
  if (!rd) {
    throw new LedgerError("Recurring Deposit not found", 404);
  }

  return rd;
};

export const payRDInstallmentForUser = async ({
  id,
  installmentNumber,
  userId,
}) => {
  const num = Number.parseInt(installmentNumber, 10);

  if (!mongoose.Types.ObjectId.isValid(id) || !Number.isInteger(num) || num < 1) {
    throw new LedgerError(
      "Valid RD ID and installment number are required",
      400
    );
  }

  await runInSession(async (session) => {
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
    const tx = await createAndPostTermDepositTx({
      transactionType: "deposit",
      toAccount: rd.account,
      amountPaise: inst.amountPaise,
      description: `RD Installment #${num} (${rd.rdNumber})`,
      userId,
      now,
      session,
    });

    inst.status = "paid";
    inst.paidAt = now;
    inst.paidBy = userId;
    inst.transaction = tx._id;
    inst.receiptNumber = generateReferenceCode("RDIR", 3);

    await rd.save({ session });
  });

  notifyRdEvent({ rdId: id, event: "rd_installment_paid", installmentNumber: num });
  const rd = await RecurringDeposit.findById(id).populate(RD_POPULATE);
  return { rd, installmentNumber: num };
};

export const markMissedRDInstallmentsForUser = async ({
  id,
  installmentNumber,
}) => {
  assertValidObjectId(id, "Invalid RD ID");

  const rd = await RecurringDeposit.findById(id);
  if (!rd) {
    throw new LedgerError("Recurring Deposit not found", 404);
  }
  if (rd.status !== "active") {
    throw new LedgerError("Recurring Deposit is closed", 409);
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

  return { rd: populated, updatedCount };
};

export const closeRecurringDepositForUser = async ({
  id,
  closureNotes = "",
  userId,
}) => {
  assertValidObjectId(id, "Invalid RD ID");

  let closedRdId = null;

  await runInSession(async (session) => {
    const { deposit: rd, account: rdAccount } =
      await findActiveTermDepositAndAccount({
        Model: RecurringDeposit,
        id,
        notFoundMessage: "Recurring Deposit not found",
        inactiveMessage: "Recurring Deposit is already closed",
        linkedAccountInactiveMessage: "Linked RD account is not active",
        session,
      });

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
      postedBy: userId,
      session,
    });

    let payoutTxId = null;
    if (payoutPaise > 0) {
      const payoutTx = await createAndPostTermDepositTx({
        transactionType: "withdrawal",
        fromAccount: rdAccount._id,
        amountPaise: payoutPaise,
        description: `RD payout (${rd.rdNumber})`,
        userId,
        now,
        session,
      });
      payoutTxId = payoutTx._id;
    }

    rdAccount.status = "closed";
    rdAccount.updatedBy = userId;
    await rdAccount.save({ session });

    rd.status = isFullMaturity ? "matured" : "premature_closed";
    rd.closedAt = now;
    rd.payoutAmountPaise = payoutPaise;
    rd.payoutAmount = paiseToRupees(payoutPaise);
    rd.closureNotes = String(closureNotes || "").trim().slice(0, 300);
    rd.closureTransaction = payoutTxId;
    rd.closedBy = userId;
    await rd.save({ session });

    closedRdId = rd._id;
  });

  notifyRdEvent({ rdId: closedRdId, event: "rd_closed" });
  return RecurringDeposit.findById(closedRdId).populate(RD_POPULATE);
};
