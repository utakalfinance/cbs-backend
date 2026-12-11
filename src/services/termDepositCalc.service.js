/**
 * Documented banking interest & maturity calculation rules (integer paise, half-up rounding).
 *
 * 1. Fixed Deposit (FD) Maturity:
 *    - Quarterly compounding: A = P * (1 + r / 400)^(4 * months / 12)
 *    - Rounded half-up (Math.round) to nearest integer paisa.
 *
 * 2. FD Premature Closure:
 *    - Minimum 7 days rule: 0 interest if closed within 7 days of opening.
 *    - Otherwise, effectiveRate = max(0, annualRate - penaltyRate) (default 1.00% penalty).
 *    - Simple interest on actual elapsed days: interest = round(P * (effectiveRate / 100) * (elapsedDays / 365)).
 *
 * 3. Recurring Deposit (RD) Maturity:
 *    - Monthly installment I paid for N months, quarterly compounding per installment:
 *      sum_{k=1..N} I * (1 + r / 400)^((N - k + 1) / 3), rounded half-up to nearest paisa.
 */

export const FD_PREMATURE_PENALTY_RATE = 1.0; // 1.00% p.a. penalty
export const FD_MIN_INTEREST_DAYS = 7;

export const addMonths = (startDate, months) => {
  const dt = new Date(startDate);
  const day = dt.getDate();
  dt.setMonth(dt.getMonth() + months);
  if (dt.getDate() < day) {
    dt.setDate(0);
  }
  return dt;
};

export const calculateFDMaturity = ({
  principalPaise,
  annualRatePercent,
  tenureMonths,
}) => {
  if (!Number.isSafeInteger(principalPaise) || principalPaise < 1) {
    throw new Error("Principal in paise must be a positive integer");
  }
  if (!Number.isFinite(annualRatePercent) || annualRatePercent < 0 || annualRatePercent > 30) {
    throw new Error("Interest rate must be between 0% and 30%");
  }
  if (!Number.isInteger(tenureMonths) || tenureMonths < 1 || tenureMonths > 120) {
    throw new Error("Tenure must be between 1 and 120 months");
  }

  const quarters = (tenureMonths / 12) * 4;
  const maturityFloat =
    principalPaise * Math.pow(1 + annualRatePercent / 400, quarters);
  const maturityAmountPaise = Math.round(maturityFloat);
  const interestPaise = Math.max(0, maturityAmountPaise - principalPaise);

  return {
    principalPaise,
    interestPaise,
    maturityAmountPaise,
    compoundingFrequency: "quarterly",
  };
};

export const calculateFDPrematurePayout = ({
  principalPaise,
  annualRatePercent,
  openedAt,
  closedAt = new Date(),
  penaltyRatePercent = FD_PREMATURE_PENALTY_RATE,
}) => {
  const start = new Date(openedAt);
  const end = new Date(closedAt);
  const elapsedDays = Math.max(
    0,
    Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24))
  );

  if (elapsedDays < FD_MIN_INTEREST_DAYS) {
    return {
      elapsedDays,
      effectiveRatePercent: 0,
      interestPaise: 0,
      payoutPaise: principalPaise,
    };
  }

  const effectiveRatePercent = Math.max(
    0,
    Number((annualRatePercent - penaltyRatePercent).toFixed(4))
  );

  const interestPaise = Math.round(
    principalPaise * (effectiveRatePercent / 100) * (elapsedDays / 365)
  );

  return {
    elapsedDays,
    effectiveRatePercent,
    interestPaise,
    payoutPaise: principalPaise + interestPaise,
  };
};

export const calculateRDMaturity = ({
  monthlyInstallmentPaise,
  annualRatePercent,
  tenureMonths,
}) => {
  if (!Number.isSafeInteger(monthlyInstallmentPaise) || monthlyInstallmentPaise < 1) {
    throw new Error("Monthly installment in paise must be a positive integer");
  }
  if (!Number.isFinite(annualRatePercent) || annualRatePercent < 0 || annualRatePercent > 30) {
    throw new Error("Interest rate must be between 0% and 30%");
  }
  if (!Number.isInteger(tenureMonths) || tenureMonths < 1 || tenureMonths > 120) {
    throw new Error("Tenure must be between 1 and 120 months");
  }

  let maturityFloat = 0;
  for (let month = 1; month <= tenureMonths; month += 1) {
    const remainingMonths = tenureMonths - month + 1;
    maturityFloat +=
      monthlyInstallmentPaise *
      Math.pow(1 + annualRatePercent / 400, remainingMonths / 3);
  }

  const totalDepositedPaise = monthlyInstallmentPaise * tenureMonths;
  const maturityAmountPaise = Math.round(maturityFloat);
  const interestPaise = Math.max(0, maturityAmountPaise - totalDepositedPaise);

  return {
    monthlyInstallmentPaise,
    totalDepositedPaise,
    interestPaise,
    maturityAmountPaise,
    compoundingFrequency: "quarterly",
  };
};
