import Account from "../models/Account.js";
import GLAccount from "../models/GLAccount.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "./gl.service.js";
import { getAccountBalancePaise, LedgerError } from "./ledger.service.js";
import { scheduleTransactionAlertEmails } from "./transactionNotification.service.js";
import { classifyLoanDpdAndAsset } from "./loanCalc.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees } from "../utils/money.js";

export const LOAN_POPULATE = [
  { path: "customer", select: "customerCode fullName phone dateOfBirth" },
  {
    path: "groupMembers",
    select: "customerCode fullName phone kycStatus membershipStatus",
  },
  { path: "branch", select: "branchCode branchName ifscCode" },
  { path: "disbursementAccount", select: "accountNumber accountType status" },
  {
    path: "loanProduct",
    select:
      "productCode productName loanType interestRate processingFeePercent foreclosureChargePercent maxLtvPercent",
  },
  { path: "appliedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "disbursedBy", select: "name employeeId" },
  { path: "closedBy", select: "name employeeId" },
];

export const loadSystemGLByCodes = async (codes, session) => {
  const docs = await GLAccount.find({
    accountCode: { $in: codes },
    status: "active",
  }).session(session);
  if (docs.length !== codes.length) return null;
  return new Map(docs.map((d) => [d.accountCode, d._id]));
};

export const refreshLoanDpdState = (loan, asOfDate = new Date(), updateEodTimestamp = false) => {
  const dpdInfo = classifyLoanDpdAndAsset({
    emiSchedule: loan.emiSchedule,
    asOfDate,
  });
  loan.dpd = dpdInfo.dpd;
  loan.assetClassification = dpdInfo.assetClassification;
  if (updateEodTimestamp) {
    loan.lastEodEvaluatedAt = asOfDate;
  }
  if (dpdInfo.isNpa && !loan.npaMarkedAt) {
    loan.npaMarkedAt = asOfDate;
  } else if (!dpdInfo.isNpa && !updateEodTimestamp) {
    loan.npaMarkedAt = null;
  }
};

export const postLoanCollectionAccounting = async ({
  loan,
  paymentMode,
  totalDuePaise,
  principalPaidPaise,
  interestPaidPaise,
  feeOrPenaltyPaise,
  description,
  narration,
  debitLineDescription,
  principalLineDescription,
  feeLineDescription,
  insufficientBalanceMessage = "Insufficient customer account balance for loan payment",
  notLinkedMessage = "No linked customer account for account debit collection",
  userId,
  now,
  session,
}) => {
  let debitTxId = null;

  if (paymentMode === "account_debit") {
    if (!loan.disbursementAccount) {
      throw new LedgerError(notLinkedMessage, 400);
    }
    const debitAccount = await Account.findOne({
      _id: loan.disbursementAccount,
      status: "active",
    }).session(session);

    if (!debitAccount) {
      throw new LedgerError("Linked customer account is not active", 400);
    }

    const availablePaise = await getAccountBalancePaise(debitAccount._id, session);
    if (availablePaise < totalDuePaise) {
      throw new LedgerError(insufficientBalanceMessage, 400);
    }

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
          description,
          status: "approved",
          initiatedBy: userId,
          approvedBy: userId,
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
          postedBy: userId,
          postedAt: now,
        },
      ],
      { session }
    );

    debitTxId = tx._id;
    scheduleTransactionAlertEmails(tx._id, session);
  }

  const debitCode = paymentMode === "account_debit" ? "2001" : "1001";
  const glMap = await loadSystemGLByCodes(
    [debitCode, "1003", "4002", "4003"],
    session
  );

  let journalDoc = null;
  if (glMap) {
    const lines = [
      {
        glAccount: glMap.get(debitCode),
        entryType: "debit",
        amountPaise: totalDuePaise,
        description: debitLineDescription || description,
      },
    ];
    if (principalPaidPaise > 0) {
      lines.push({
        glAccount: glMap.get("1003"),
        entryType: "credit",
        amountPaise: principalPaidPaise,
        description:
          principalLineDescription || `Principal collection (${loan.loanNumber})`,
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
    if (feeOrPenaltyPaise > 0) {
      lines.push({
        glAccount: glMap.get("4003"),
        entryType: "credit",
        amountPaise: feeOrPenaltyPaise,
        description:
          feeLineDescription || `Loan fee / penalty income (${loan.loanNumber})`,
      });
    }

    journalDoc = await postJournalEntry({
      narration,
      lines,
      postedBy: userId,
      sourceModule: "transaction",
      referenceId: debitTxId || loan._id,
      referenceNumber: loan.loanNumber,
      session,
    });
  }

  return { debitTxId, journalDoc };
};

const VALID_EMPLOYMENT_TYPES = new Set([
  "",
  "salaried",
  "self_employed",
  "business",
  "agriculture",
  "retired",
  "other",
]);

const parseOptionalNonNegPaise = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
};

export const parseOriginationDetails = ({
  product,
  loanType,
  principalPaise,
  employmentProfile = {},
  guarantor = {},
  collateral = {},
  collateralDetails = "",
}) => {
  const effectiveLoanType = loanType || product?.loanType || "personal";
  const empType = String(employmentProfile?.employmentType || "").trim();
  if (!VALID_EMPLOYMENT_TYPES.has(empType)) {
    return { error: "Invalid employment type." };
  }

  const parsedExperience =
    employmentProfile?.workExperienceYears !== undefined &&
    employmentProfile?.workExperienceYears !== null &&
    employmentProfile?.workExperienceYears !== ""
      ? Number(employmentProfile.workExperienceYears)
      : null;

  if (
    parsedExperience !== null &&
    (!Number.isFinite(parsedExperience) ||
      parsedExperience < 0 ||
      parsedExperience > 70)
  ) {
    return { error: "Work experience must be between 0 and 70 years." };
  }

  const cleanEmployment = {
    employmentType: empType,
    employerOrBusinessName: String(employmentProfile?.employerOrBusinessName || "")
      .trim()
      .slice(0, 120),
    designationOrNature: String(employmentProfile?.designationOrNature || "")
      .trim()
      .slice(0, 100),
    workExperienceYears: parsedExperience,
  };

  const hasGuarantor = Boolean(guarantor?.hasGuarantor);
  let cleanGuarantor = { hasGuarantor: false };
  if (hasGuarantor) {
    const gName = String(guarantor?.fullName || "").trim().slice(0, 100);
    const gRel = String(guarantor?.relationship || "").trim().slice(0, 60);
    if (!gName || !gRel) {
      return {
        error:
          "Guarantor full name and relationship are required when adding a guarantor.",
      };
    }
    const gPhone = String(guarantor?.phone || "").trim().slice(0, 15);
    if (gPhone && !/^[6-9]\d{9}$/.test(gPhone)) {
      return {
        error: "Guarantor phone must be a valid 10-digit Indian mobile number.",
      };
    }
    const gPan = String(guarantor?.panNumber || "")
      .trim()
      .toUpperCase()
      .slice(0, 10);
    if (gPan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(gPan)) {
      return { error: "Guarantor PAN format is invalid." };
    }
    cleanGuarantor = {
      hasGuarantor: true,
      fullName: gName,
      relationship: gRel,
      phone: gPhone,
      panNumber: gPan,
      monthlyIncomePaise: parseOptionalNonNegPaise(guarantor?.monthlyIncome) || 0,
      address: String(guarantor?.address || "").trim().slice(0, 250),
    };
  }

  const cleanCollateral = {};
  let summaryText = String(collateralDetails || "").trim().slice(0, 250);

  if (effectiveLoanType === "gold") {
    const gross =
      collateral?.goldGrossWeightGrams !== undefined &&
      collateral?.goldGrossWeightGrams !== ""
        ? Number(collateral.goldGrossWeightGrams)
        : null;
    const net =
      collateral?.goldNetWeightGrams !== undefined &&
      collateral?.goldNetWeightGrams !== ""
        ? Number(collateral.goldNetWeightGrams)
        : null;
    const purity =
      collateral?.goldPurityKarat !== undefined &&
      collateral?.goldPurityKarat !== ""
        ? Number(collateral.goldPurityKarat)
        : null;
    const ratePaise = parseOptionalNonNegPaise(collateral?.goldRatePerGram);

    if (gross !== null || net !== null || purity !== null || ratePaise !== null) {
      if (
        !Number.isFinite(gross) ||
        gross <= 0 ||
        !Number.isFinite(net) ||
        net <= 0 ||
        net > gross
      ) {
        return {
          error: "Gold net weight must be positive and cannot exceed gross weight.",
        };
      }
      if (![18, 20, 22, 24].includes(purity)) {
        return { error: "Gold purity must be 18K, 20K, 22K, or 24K." };
      }
      if (!ratePaise || ratePaise <= 0) {
        return { error: "Gold rate per gram must be greater than zero." };
      }

      const valuationPaise = Math.round(net * ratePaise);
      const ltvPercent = Number(((principalPaise / valuationPaise) * 100).toFixed(2));
      const maxLtv = product.maxLtvPercent ?? 75;

      if (ltvPercent > maxLtv) {
        return {
          error: `Requested amount exceeds ${maxLtv}% gold LTV limit (valuation: ₹${paiseToRupees(valuationPaise)}, LTV: ${ltvPercent}%).`,
        };
      }

      cleanCollateral.goldGrossWeightGrams = gross;
      cleanCollateral.goldNetWeightGrams = net;
      cleanCollateral.goldPurityKarat = purity;
      cleanCollateral.goldRatePerGramPaise = ratePaise;
      cleanCollateral.goldValuationPaise = valuationPaise;
      cleanCollateral.goldPacketNumber = String(collateral?.goldPacketNumber || "")
        .trim()
        .slice(0, 60);
      cleanCollateral.ltvPercent = ltvPercent;

      if (!summaryText) {
        summaryText = `${purity}K Gold • Net ${net}g (Gross ${gross}g) • LTV ${ltvPercent}%`;
      }
    }
  } else if (effectiveLoanType === "vehicle") {
    const exShowroomPaise = parseOptionalNonNegPaise(collateral?.vehicleExShowroom);
    const downPaymentPaise = parseOptionalNonNegPaise(collateral?.vehicleDownPayment);
    cleanCollateral.vehicleMakeModel = String(collateral?.vehicleMakeModel || "")
      .trim()
      .slice(0, 120);
    cleanCollateral.vehicleRegistrationNo = String(
      collateral?.vehicleRegistrationNo || ""
    )
      .trim()
      .toUpperCase()
      .slice(0, 30);
    cleanCollateral.vehicleChassisNo = String(collateral?.vehicleChassisNo || "")
      .trim()
      .toUpperCase()
      .slice(0, 50);
    cleanCollateral.dealerName = String(collateral?.dealerName || "")
      .trim()
      .slice(0, 120);

    if (exShowroomPaise !== null && exShowroomPaise > 0) {
      cleanCollateral.vehicleExShowroomPaise = exShowroomPaise;
      cleanCollateral.vehicleDownPaymentPaise = downPaymentPaise;
      const ltvPercent = Number(((principalPaise / exShowroomPaise) * 100).toFixed(2));
      const maxLtv = product.maxLtvPercent ?? 85;
      if (ltvPercent > maxLtv) {
        return {
          error: `Requested amount exceeds ${maxLtv}% vehicle LTV limit (Asset value: ₹${paiseToRupees(exShowroomPaise)}, LTV: ${ltvPercent}%).`,
        };
      }
      cleanCollateral.ltvPercent = ltvPercent;
    }

    if (!summaryText && cleanCollateral.vehicleMakeModel) {
      summaryText = `${cleanCollateral.vehicleMakeModel}${
        cleanCollateral.vehicleRegistrationNo
          ? ` (${cleanCollateral.vehicleRegistrationNo})`
          : ""
      }`;
    }
  } else {
    const assetDesc = String(collateral?.assetDescription || "")
      .trim()
      .slice(0, 250);
    const estValPaise = parseOptionalNonNegPaise(collateral?.estimatedValue);
    const regNo = String(collateral?.registrationOrSerialNo || "")
      .trim()
      .slice(0, 80);

    if (assetDesc) cleanCollateral.assetDescription = assetDesc;
    if (estValPaise !== null) cleanCollateral.estimatedValuePaise = estValPaise;
    if (regNo) cleanCollateral.registrationOrSerialNo = regNo;
    if (!summaryText && assetDesc) summaryText = assetDesc;
  }

  return {
    employmentProfile: cleanEmployment,
    guarantor: cleanGuarantor,
    collateral: cleanCollateral,
    collateralDetails: summaryText,
  };
};

export const handleLoanError = (
  res,
  error,
  { logLabel, fallbackMessage, unexpectedStatus = 500, useErrorMessage = false }
) => {
  if (error instanceof LedgerError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.extra || {}),
    });
  }

  console.error(logLabel, error);
  return res.status(unexpectedStatus).json({
    success: false,
    message: useErrorMessage ? error?.message || fallbackMessage : fallbackMessage,
  });
};
