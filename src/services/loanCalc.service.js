import { addMonths } from "./termDepositCalc.service.js";

export const MAX_FOIR_RATIO = 0.5; // Max 50% of monthly income towards debt obligations

export const REPAYMENT_FREQUENCIES = [
  "monthly",
  "daily",
  "weekly",
  "fortnightly",
];

export const LOAN_TYPE_ALLOWED_FREQUENCIES = {
  personal: ["monthly"],
  group: ["daily", "weekly", "fortnightly"],
  business: ["daily", "weekly", "fortnightly"],
  gold: ["monthly"],
  vehicle: ["monthly"],
  other: ["monthly"],
};

const addDays = (startDate, days) => {
  const base = new Date(startDate);
  const result = new Date(base.getTime() + days * 86400000);
  return result;
};

export const addInstallmentPeriod = (
  startDate,
  stepIndex,
  frequency = "monthly"
) => {
  switch (frequency) {
    case "daily":
      return addDays(startDate, stepIndex);
    case "weekly":
      return addDays(startDate, stepIndex * 7);
    case "fortnightly":
      return addDays(startDate, stepIndex * 15);
    case "monthly":
    default:
      return addMonths(startDate, stepIndex);
  }
};

export const getPeriodicInterestRate = (
  annualRatePercent,
  frequency = "monthly"
) => {
  const annual = Number(annualRatePercent) || 0;
  if (annual <= 0) return 0;
  switch (frequency) {
    case "daily":
      return annual / (365 * 100);
    case "weekly":
      return (annual * 7) / (365 * 100);
    case "fortnightly":
      return (annual * 15) / (365 * 100);
    case "monthly":
    default:
      return annual / (12 * 100);
  }
};

export const toMonthlyEquivalentInstallmentPaise = (
  installmentPaise,
  frequency = "monthly"
) => {
  const amt = Number(installmentPaise) || 0;
  switch (frequency) {
    case "daily":
      return Math.round(amt * 30);
    case "weekly":
      return Math.round(amt * (30 / 7));
    case "fortnightly":
      return Math.round(amt * 2);
    case "monthly":
    default:
      return amt;
  }
};

export const estimateTenureMonths = (
  installmentsCount,
  frequency = "monthly"
) => {
  const count = Number.parseInt(installmentsCount, 10) || 1;
  switch (frequency) {
    case "daily":
      return Math.min(360, Math.max(1, Math.round(count / 30)));
    case "weekly":
      return Math.min(360, Math.max(1, Math.round((count * 7) / 30)));
    case "fortnightly":
      return Math.min(360, Math.max(1, Math.round((count * 15) / 30)));
    case "monthly":
    default:
      return Math.min(360, Math.max(1, count));
  }
};

/**
 * Generates a reducing-balance installment amortization schedule in integer paise.
 * Supports monthly, daily, weekly, and 15-day (fortnightly) repayment frequencies.
 * Adjusts the final installment so total scheduled principal equals principalPaise exactly.
 */
export const calculateReducingBalanceEMI = ({
  principalPaise,
  annualRatePercent,
  tenureMonths,
  installmentsCount,
  repaymentFrequency = "monthly",
  startDate = new Date(),
}) => {
  const count = Number.isInteger(installmentsCount)
    ? installmentsCount
    : tenureMonths;

  if (!Number.isSafeInteger(principalPaise) || principalPaise < 100) {
    throw new Error("Principal in paise must be at least 100");
  }
  if (!Number.isFinite(annualRatePercent) || annualRatePercent < 0 || annualRatePercent > 48) {
    throw new Error("Annual interest rate must be between 0% and 48%");
  }
  if (!Number.isInteger(count) || count < 1 || count > 1825) {
    throw new Error("Installments count must be between 1 and 1825");
  }

  const periodicRate = getPeriodicInterestRate(
    annualRatePercent,
    repaymentFrequency
  );
  let baseEmiPaise;

  if (periodicRate === 0) {
    baseEmiPaise = Math.round(principalPaise / count);
  } else {
    const factor = Math.pow(1 + periodicRate, count);
    baseEmiPaise = Math.round(
      (principalPaise * periodicRate * factor) / (factor - 1)
    );
  }

  const schedule = [];
  let remainingPrincipal = principalPaise;
  let totalInterestPaise = 0;
  let totalPayablePaise = 0;

  for (let i = 1; i <= count; i += 1) {
    const interestPaise =
      periodicRate === 0 ? 0 : Math.round(remainingPrincipal * periodicRate);

    let principalComponentPaise;
    let emiPaise;

    if (i === count) {
      principalComponentPaise = remainingPrincipal;
      emiPaise = principalComponentPaise + interestPaise;
    } else {
      principalComponentPaise = Math.min(
        remainingPrincipal,
        Math.max(0, baseEmiPaise - interestPaise)
      );
      emiPaise = principalComponentPaise + interestPaise;
    }

    remainingPrincipal -= principalComponentPaise;
    totalInterestPaise += interestPaise;
    totalPayablePaise += emiPaise;

    schedule.push({
      installmentNumber: i,
      dueDate: addInstallmentPeriod(startDate, i, repaymentFrequency),
      emiPaise,
      principalPaise: principalComponentPaise,
      interestPaise,
      penaltyPaise: 0,
      paidAmountPaise: 0,
      remainingPrincipalPaise: remainingPrincipal,
      status: "pending",
    });
  }

  return {
    emiPaise: baseEmiPaise,
    totalInterestPaise,
    totalPayablePaise,
    schedule,
  };
};

/**
 * Computes late-payment penalty in integer paise based on overdue days.
 */
export const calculateLatePenaltyPaise = ({
  overdueAmountPaise,
  dueDate,
  asOfDate = new Date(),
  penaltyRatePercentPerMonth = 2.0,
}) => {
  if (overdueAmountPaise <= 0) return 0;
  const due = new Date(dueDate);
  const now = new Date(asOfDate);
  const overdueDays = Math.floor((now.getTime() - due.getTime()) / 86400000);
  if (overdueDays <= 0) return 0;

  return Math.round(
    overdueAmountPaise * (penaltyRatePercentPerMonth / 100) * (overdueDays / 30)
  );
};

/**
 * Assesses borrower eligibility based on age, customer status, and FOIR (<= 50%).
 */
export const assessLoanEligibility = ({
  customer,
  monthlyIncomePaise,
  existingObligationsPaise = 0,
  proposedEmiPaise,
  repaymentFrequency = "monthly",
}) => {
  const reasons = [];

  if (!customer || customer.status !== "active") {
    reasons.push("Customer must be active");
  }

  if (customer?.dateOfBirth) {
    const dob = new Date(customer.dateOfBirth);
    const age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 86400000));
    if (age < 18) reasons.push("Applicant must be at least 18 years old");
    if (age > 70) reasons.push("Applicant age exceeds maximum limit (70 years)");
  }

  if (!Number.isSafeInteger(monthlyIncomePaise) || monthlyIncomePaise <= 0) {
    reasons.push("Valid positive monthly income is required");
  }

  const maxAllowedObligationPaise = Math.floor(
    (monthlyIncomePaise || 0) * MAX_FOIR_RATIO
  );
  const monthlyEquivalentEmiPaise = toMonthlyEquivalentInstallmentPaise(
    proposedEmiPaise,
    repaymentFrequency
  );
  const totalObligationPaise =
    existingObligationsPaise + monthlyEquivalentEmiPaise;

  if (monthlyIncomePaise > 0 && totalObligationPaise > maxAllowedObligationPaise) {
    reasons.push(
      `Total monthly obligations exceed 50% of monthly income (max eligible monthly obligation: ₹${Math.max(0, (maxAllowedObligationPaise - existingObligationsPaise) / 100).toFixed(2)})`
    );
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    maxEligibleEmiPaise: Math.max(
      0,
      maxAllowedObligationPaise - existingObligationsPaise
    ),
    monthlyEquivalentEmiPaise,
  };
};

/**
 * Computes itemized early loan foreclosure payoff in integer paise.
 */
export const calculateForeclosureQuote = ({
  loan,
  asOfDate = new Date(),
  foreclosureChargePercent = 2.0,
  waiveForeclosureFee = false,
}) => {
  const now = new Date(asOfDate);
  const outstandingPrincipalPaise = loan.outstandingPrincipalPaise || 0;
  const schedule = loan.emiSchedule || [];

  let lastPaidInst = null;
  let unpaidPenaltyPaise = 0;

  for (const inst of schedule) {
    if (inst.status === "paid") {
      lastPaidInst = inst;
    } else {
      let pen = inst.penaltyPaise || 0;
      if (pen === 0 && new Date(inst.dueDate) < now) {
        pen = calculateLatePenaltyPaise({
          overdueAmountPaise: inst.emiPaise,
          dueDate: inst.dueDate,
          asOfDate: now,
          penaltyRatePercentPerMonth: loan.latePenaltyRatePerMonth,
        });
      }
      unpaidPenaltyPaise += pen;
    }
  }

  const anchorDate = new Date(
    lastPaidInst?.paidAt ||
      lastPaidInst?.dueDate ||
      loan.disbursedAt ||
      loan.createdAt ||
      now
  );

  const elapsedDays = Math.min(
    365,
    Math.max(0, Math.floor((now.getTime() - anchorDate.getTime()) / 86400000))
  );

  const accruedInterestPaise =
    outstandingPrincipalPaise > 0 && loan.interestRate > 0
      ? Math.round(
          outstandingPrincipalPaise *
            (loan.interestRate / 100) *
            (elapsedDays / 365)
        )
      : 0;

  const effectiveChargePercent = waiveForeclosureFee
    ? 0
    : Number(foreclosureChargePercent) || 0;

  const foreclosureChargePaise =
    outstandingPrincipalPaise > 0 && effectiveChargePercent > 0
      ? Math.round(outstandingPrincipalPaise * (effectiveChargePercent / 100))
      : 0;

  const totalPayablePaise =
    outstandingPrincipalPaise +
    accruedInterestPaise +
    unpaidPenaltyPaise +
    foreclosureChargePaise;

  return {
    outstandingPrincipalPaise,
    accruedInterestPaise,
    elapsedDays,
    unpaidPenaltyPaise,
    foreclosureChargePercent: effectiveChargePercent,
    foreclosureChargePaise,
    totalPayablePaise,
  };
};

/**
 * Recalculates remaining unpaid EMI schedule after a lump-sum principal prepayment.
 */
export const recalculateScheduleAfterPrepayment = ({
  loan,
  prepaymentPaise,
  mode = "reduce_tenure",
  asOfDate = new Date(),
}) => {
  const remainingPrincipalPaise =
    (loan.outstandingPrincipalPaise || 0) - prepaymentPaise;

  if (remainingPrincipalPaise <= 0) {
    throw new Error("Use foreclosure to settle the full outstanding principal");
  }

  const paidInstallments = (loan.emiSchedule || []).filter(
    (i) => i.status === "paid"
  );
  const unpaidInstallments = (loan.emiSchedule || []).filter(
    (i) => i.status !== "paid"
  );

  if (unpaidInstallments.length === 0) {
    throw new Error("No remaining unpaid installments to reschedule");
  }

  const frequency = loan.repaymentFrequency || "monthly";
  const firstUnpaidIdx =
    (paidInstallments[paidInstallments.length - 1]?.installmentNumber || 0) + 1;
  const firstDueDate = new Date(unpaidInstallments[0].dueDate || asOfDate);
  const startBase = addInstallmentPeriod(firstDueDate, -1, frequency);

  if (mode === "reduce_emi") {
    const recalculated = calculateReducingBalanceEMI({
      principalPaise: remainingPrincipalPaise,
      annualRatePercent: loan.interestRate,
      installmentsCount: unpaidInstallments.length,
      repaymentFrequency: frequency,
      startDate: startBase,
    });

    const newUnpaid = recalculated.schedule.map((item, idx) => ({
      ...item,
      installmentNumber: firstUnpaidIdx + idx,
      dueDate: unpaidInstallments[idx]?.dueDate || item.dueDate,
    }));

    return {
      newSchedule: [...paidInstallments, ...newUnpaid],
      newEmiPaise: recalculated.emiPaise,
      remainingInstallmentsCount: newUnpaid.length,
    };
  }

  // reduce_tenure: preserve original installment amount and shorten remaining schedule
  const periodicRate = getPeriodicInterestRate(loan.interestRate, frequency);
  const targetEmiPaise = loan.emiPaise;
  const newUnpaid = [];
  let remaining = remainingPrincipalPaise;
  let periodOffset = 0;

  while (remaining > 0 && periodOffset < 1825) {
    const interestPaise =
      periodicRate === 0 ? 0 : Math.round(remaining * periodicRate);
    let principalComponentPaise;
    let emiPaise;

    if (remaining + interestPaise <= targetEmiPaise || periodOffset === 1824) {
      principalComponentPaise = remaining;
      emiPaise = principalComponentPaise + interestPaise;
    } else {
      principalComponentPaise = Math.max(1, targetEmiPaise - interestPaise);
      if (principalComponentPaise > remaining) {
        principalComponentPaise = remaining;
      }
      emiPaise = principalComponentPaise + interestPaise;
    }

    remaining -= principalComponentPaise;
    const dueDate =
      unpaidInstallments[periodOffset]?.dueDate ||
      addInstallmentPeriod(firstDueDate, periodOffset, frequency);

    newUnpaid.push({
      installmentNumber: firstUnpaidIdx + periodOffset,
      dueDate,
      emiPaise,
      principalPaise: principalComponentPaise,
      interestPaise,
      penaltyPaise: 0,
      paidAmountPaise: 0,
      remainingPrincipalPaise: remaining,
      status: "pending",
      paidAt: null,
    });

    periodOffset += 1;
  }

  return {
    newSchedule: [...paidInstallments, ...newUnpaid],
    newEmiPaise: targetEmiPaise,
    remainingInstallmentsCount: newUnpaid.length,
  };
};

/**
 * Classifies Days Past Due (DPD) and RBI IRAC asset status from an EMI schedule.
 */
export const classifyLoanDpdAndAsset = ({
  emiSchedule = [],
  asOfDate = new Date(),
}) => {
  const now = new Date(asOfDate);
  let earliestOverdueDate = null;
  let overdueInstallmentsCount = 0;
  let overdueAmountPaise = 0;

  for (const inst of emiSchedule) {
    if (inst.status === "paid") continue;
    const due = new Date(inst.dueDate);
    if (due < now) {
      overdueInstallmentsCount += 1;
      overdueAmountPaise += (inst.emiPaise || 0) + (inst.penaltyPaise || 0);
      if (!earliestOverdueDate || due < earliestOverdueDate) {
        earliestOverdueDate = due;
      }
    }
  }

  if (!earliestOverdueDate) {
    return {
      dpd: 0,
      assetClassification: "standard",
      isNpa: false,
      overdueInstallmentsCount: 0,
      overdueAmountPaise: 0,
    };
  }

  const dpd = Math.max(
    1,
    Math.floor((now.getTime() - earliestOverdueDate.getTime()) / 86400000)
  );

  let assetClassification = "sma_0";
  if (dpd > 90) {
    assetClassification = "npa";
  } else if (dpd > 60) {
    assetClassification = "sma_2";
  } else if (dpd > 30) {
    assetClassification = "sma_1";
  }

  return {
    dpd,
    assetClassification,
    isNpa: assetClassification === "npa",
    overdueInstallmentsCount,
    overdueAmountPaise,
  };
};
