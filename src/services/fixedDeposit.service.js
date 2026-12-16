import FixedDeposit from "../models/FixedDeposit.js";
import { LedgerError } from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import {
  addMonths,
  calculateFDMaturity,
  calculateFDPrematurePayout,
  FD_MIN_INTEREST_DAYS,
  FD_PREMATURE_PENALTY_RATE,
} from "./termDepositCalc.service.js";
import {
  assertEligibleTermDepositCustomer,
  createAndPostTermDepositTx,
  FD_POPULATE,
  findActiveTermDepositAndAccount,
  listTermDeposits,
  openTermDepositAccount,
  parseRupeesToPaise,
  postInterestAccrual,
  runInSession,
} from "./termDepositHelpers.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { paiseToRupees } from "../utils/money.js";
import { notifyFdEvent } from "./productNotification.service.js";

const computeFDMaturity = (params) => {
  try {
    return calculateFDMaturity(params);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

export const createFixedDepositForUser = async ({ body, userId }) => {
  const {
    customerId,
    principalAmount,
    interestRate,
    tenureMonths,
    autoRenew = false,
    nominee,
  } = body;

  assertValidObjectId(customerId, "Valid customer ID is required");

  const principalPaise = parseRupeesToPaise(principalAmount);
  const parsedRate = Number(interestRate);
  const parsedTenure = Number.parseInt(tenureMonths, 10);

  const calc = computeFDMaturity({
    principalPaise,
    annualRatePercent: parsedRate,
    tenureMonths: parsedTenure,
  });

  let createdFdId = null;

  await runInSession(async (session) => {
    const customer = await assertEligibleTermDepositCustomer(customerId, session);
    const now = new Date();

    const fdAccount = await openTermDepositAccount({
      customerId: customer._id,
      branch: customer.homeBranch,
      accountType: "fixed_deposit",
      nominee,
      userId,
      now,
      session,
    });

    const fdNumber = generateReferenceCode("FD", 3);
    const receiptNumber = generateReferenceCode("FDRC", 3);
    const maturityDate = addMonths(now, parsedTenure);

    const openingTx = await createAndPostTermDepositTx({
      transactionType: "deposit",
      toAccount: fdAccount._id,
      amountPaise: principalPaise,
      description: `Fixed Deposit opening (${fdNumber})`,
      userId,
      now,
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
          createdBy: userId,
        },
      ],
      { session }
    );

    createdFdId = fd._id;
  });

  notifyFdEvent({ fdId: createdFdId, event: "fd_opened" });
  return FixedDeposit.findById(createdFdId).populate(FD_POPULATE);
};

export const listFixedDeposits = (query) =>
  listTermDeposits({
    Model: FixedDeposit,
    populate: FD_POPULATE,
    numberField: "fdNumber",
    query,
  });

export const fetchFixedDepositById = async (id) => {
  assertValidObjectId(id, "Invalid FD ID");

  const fd = await FixedDeposit.findById(id).populate(FD_POPULATE);
  if (!fd) {
    throw new LedgerError("Fixed Deposit not found", 404);
  }

  return fd;
};

export const closeFixedDepositForUser = async ({
  id,
  closureNotes = "",
  userId,
}) => {
  assertValidObjectId(id, "Invalid FD ID");

  let closedFdId = null;

  await runInSession(async (session) => {
    const { deposit: fd, account: fdAccount } =
      await findActiveTermDepositAndAccount({
        Model: FixedDeposit,
        id,
        notFoundMessage: "Fixed Deposit not found",
        inactiveMessage: "Fixed Deposit is already closed or renewed",
        linkedAccountInactiveMessage: "Linked FD account is not active",
        session,
      });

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
      postedBy: userId,
      session,
    });

    const payoutTx = await createAndPostTermDepositTx({
      transactionType: "withdrawal",
      fromAccount: fdAccount._id,
      amountPaise: payoutPaise,
      description: `FD payout (${fd.fdNumber})`,
      userId,
      now,
      session,
    });

    fdAccount.status = "closed";
    fdAccount.updatedBy = userId;
    await fdAccount.save({ session });

    fd.status = isMatured ? "matured" : "premature_closed";
    fd.closedAt = now;
    fd.payoutAmountPaise = payoutPaise;
    fd.payoutAmount = paiseToRupees(payoutPaise);
    fd.penaltyRateApplied = penaltyRateApplied;
    fd.closureNotes = String(closureNotes || "").trim().slice(0, 300);
    fd.closureTransaction = payoutTx._id;
    fd.closedBy = userId;
    await fd.save({ session });

    closedFdId = fd._id;
  });

  notifyFdEvent({ fdId: closedFdId, event: "fd_closed" });
  return FixedDeposit.findById(closedFdId).populate(FD_POPULATE);
};

export const renewFixedDepositForUser = async ({ id, body = {}, userId }) => {
  assertValidObjectId(id, "Invalid FD ID");

  const {
    tenureMonths,
    interestRate,
    renewWithInterest = true,
  } = body || {};

  let newFdId = null;

  await runInSession(async (session) => {
    const { deposit: oldFd, account: oldAccount } =
      await findActiveTermDepositAndAccount({
        Model: FixedDeposit,
        id,
        notFoundMessage: "Fixed Deposit not found",
        inactiveMessage: "Only active Fixed Deposits can be renewed",
        linkedAccountInactiveMessage: "Linked FD account is not active",
        session,
      });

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
      postedBy: userId,
      session,
    });

    const newPrincipalPaise = renewWithInterest
      ? oldFd.principalPaise + earnedInterestPaise
      : oldFd.principalPaise;

    const calc = computeFDMaturity({
      principalPaise: newPrincipalPaise,
      annualRatePercent: nextRate,
      tenureMonths: nextTenure,
    });

    const newAccount = await openTermDepositAccount({
      customerId: oldFd.customer,
      branch: oldAccount.branch,
      accountType: "fixed_deposit",
      accountMode: oldAccount.accountMode || "single",
      nominee: oldAccount.nominee,
      statusReason: "Renewed from matured FD",
      userId,
      now,
      session,
    });

    const newFdNumber = generateReferenceCode("FD", 3);
    const newReceiptNumber = generateReferenceCode("FDRC", 3);

    const transferTx = await createAndPostTermDepositTx({
      transactionType: "transfer",
      fromAccount: oldAccount._id,
      toAccount: newAccount._id,
      amountPaise: newPrincipalPaise,
      description: `FD renewal transfer ${oldFd.fdNumber} -> ${newFdNumber}`,
      userId,
      now,
      session,
    });

    // If renewing principal only and interest was earned, pay out remaining interest
    if (!renewWithInterest && earnedInterestPaise > 0) {
      await createAndPostTermDepositTx({
        transactionType: "withdrawal",
        fromAccount: oldAccount._id,
        amountPaise: earnedInterestPaise,
        description: `FD renewal interest payout (${oldFd.fdNumber})`,
        userId,
        now,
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
          createdBy: userId,
        },
      ],
      { session }
    );

    oldAccount.status = "closed";
    oldAccount.updatedBy = userId;
    await oldAccount.save({ session });

    oldFd.status = "renewed";
    oldFd.closedAt = now;
    oldFd.payoutAmountPaise = oldFd.principalPaise + earnedInterestPaise;
    oldFd.payoutAmount = paiseToRupees(oldFd.payoutAmountPaise);
    oldFd.renewedTo = newFd._id;
    oldFd.closureTransaction = transferTx._id;
    oldFd.closedBy = userId;
    await oldFd.save({ session });

    newFdId = newFd._id;
  });

  notifyFdEvent({ fdId: newFdId, event: "fd_renewed" });
  return FixedDeposit.findById(newFdId).populate(FD_POPULATE);
};
