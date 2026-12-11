import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import GLAccount from "../models/GLAccount.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import LoanProduct from "../models/LoanProduct.js";
import LoanRepayment from "../models/LoanRepayment.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "../services/gl.service.js";
import { getAccountBalancePaise, LedgerError } from "../services/ledger.service.js";
import {
  LOAN_TYPE_ALLOWED_FREQUENCIES,
  REPAYMENT_FREQUENCIES,
  assessLoanEligibility,
  calculateForeclosureQuote,
  calculateLatePenaltyPaise,
  calculateReducingBalanceEMI,
  classifyLoanDpdAndAsset,
  estimateTenureMonths,
  recalculateScheduleAfterPrepayment,
} from "../services/loanCalc.service.js";
import { runLoanEodJob } from "../services/loanEod.service.js";
import { PERMISSIONS, ROLE_PERMISSIONS } from "../config/permissions.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import {
  deleteEncryptedKycDocument,
  readEncryptedKycDocument,
  saveEncryptedKycDocument,
} from "../utils/kycStorage.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const buildCode = (prefix) => {
  const ts = Date.now().toString();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}${ts}${rnd}`;
};

const DEFAULT_LOAN_PRODUCTS = [
  {
    productCode: "LP-PERS",
    productName: "Personal Loan",
    loanType: "personal",
    interestRate: 14.0,
    minAmountPaise: 1000000, // ₹10,000
    maxAmountPaise: 100000000, // ₹10,00,000
    minTenureMonths: 6,
    maxTenureMonths: 60,
    processingFeePercent: 1.5,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
  {
    productCode: "LP-GRP",
    productName: "Group Loan",
    loanType: "group",
    interestRate: 12.0,
    minAmountPaise: 500000, // ₹5,000
    maxAmountPaise: 50000000, // ₹5,00,000
    minTenureMonths: 3,
    maxTenureMonths: 36,
    processingFeePercent: 1.0,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
  {
    productCode: "LP-BUS",
    productName: "Business Loan",
    loanType: "business",
    interestRate: 13.5,
    minAmountPaise: 2500000, // ₹25,000
    maxAmountPaise: 250000000, // ₹25,00,000
    minTenureMonths: 6,
    maxTenureMonths: 84,
    processingFeePercent: 1.0,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
];

const LOAN_POPULATE = [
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

const loadSystemGLByCodes = async (codes, session) => {
  const docs = await GLAccount.find({
    accountCode: { $in: codes },
    status: "active",
  }).session(session);
  if (docs.length !== codes.length) return null;
  return new Map(docs.map((d) => [d.accountCode, d._id]));
};

// ===================== LOAN PRODUCTS =====================

export const seedLoanProducts = async (req, res) => {
  try {
    let createdCount = 0;
    for (const item of DEFAULT_LOAN_PRODUCTS) {
      const exists = await LoanProduct.findOne({ productCode: item.productCode });
      if (!exists) {
        await LoanProduct.create({ ...item, createdBy: req.user._id });
        createdCount += 1;
      }
    }
    const products = await LoanProduct.find().sort({ productCode: 1 });
    return res.status(200).json({
      success: true,
      message:
        createdCount > 0
          ? `Seeded ${createdCount} default loan product(s)`
          : "Default loan products already exist",
      data: products,
    });
  } catch (error) {
    console.error("Seed loan products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to seed loan products",
    });
  }
};

export const getLoanProducts = async (req, res) => {
  try {
    const existingCount = await LoanProduct.countDocuments();
    if (existingCount === 0 && req.user?._id) {
      for (const item of DEFAULT_LOAN_PRODUCTS) {
        await LoanProduct.create({ ...item, createdBy: req.user._id }).catch(
          () => { }
        );
      }
    }

    const { loanType, status } = req.query;
    const filter = {};
    if (loanType) filter.loanType = loanType;
    if (status) filter.status = status;

    const products = await LoanProduct.find(filter).sort({ productCode: 1 }).lean();
    return res.status(200).json({
      success: true,
      data: products.map((p) => ({
        ...p,
        minAmount: paiseToRupees(p.minAmountPaise),
        maxAmount: paiseToRupees(p.maxAmountPaise),
      })),
    });
  } catch (error) {
    console.error("Get loan products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch loan products",
    });
  }
};

export const createLoanProduct = async (req, res) => {
  try {
    const {
      productCode,
      productName,
      loanType,
      interestRate,
      minAmount,
      maxAmount,
      minTenureMonths,
      maxTenureMonths,
      processingFeePercent = 1.0,
      agentCommissionPercent = 1.0,
      latePenaltyRatePerMonth = 2.0,
      maxLtvPercent,
    } = req.body;

    if (!productCode?.trim() || !productName?.trim() || !loanType) {
      return res.status(400).json({
        success: false,
        message: "Product code, name, and loan type are required",
      });
    }

    let minAmountPaise;
    let maxAmountPaise;
    try {
      minAmountPaise = rupeesToPaise(minAmount);
      maxAmountPaise = rupeesToPaise(maxAmount);
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    if (minAmountPaise > maxAmountPaise) {
      return res.status(400).json({
        success: false,
        message: "Minimum amount cannot exceed maximum amount",
      });
    }

    const minT = Number.parseInt(minTenureMonths, 10);
    const maxT = Number.parseInt(maxTenureMonths, 10);
    if (!Number.isInteger(minT) || !Number.isInteger(maxT) || minT > maxT) {
      return res.status(400).json({
        success: false,
        message: "Valid minimum and maximum tenure months are required",
      });
    }

    const product = await LoanProduct.create({
      productCode: productCode.trim().toUpperCase(),
      productName: productName.trim(),
      loanType,
      interestRate: Number(interestRate),
      minAmountPaise,
      maxAmountPaise,
      minTenureMonths: minT,
      maxTenureMonths: maxT,
      processingFeePercent: Number(processingFeePercent),
      agentCommissionPercent: Number(agentCommissionPercent ?? 1.0),
      latePenaltyRatePerMonth: Number(latePenaltyRatePerMonth),
      maxLtvPercent:
        maxLtvPercent !== undefined && maxLtvPercent !== "" && maxLtvPercent !== null
          ? Number(maxLtvPercent)
          : loanType === "gold"
            ? 75
            : loanType === "vehicle"
              ? 85
              : null,
      createdBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Loan product created successfully",
      data: product,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Loan product code already exists",
      });
    }
    console.error("Create loan product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create loan product",
    });
  }
};

export const updateLoanProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan product ID" });
    }

    const product = await LoanProduct.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: "Loan product not found" });
    }

    const numericFields = [
      ["interestRate", 0, 48, "Interest rate"],
      ["processingFeePercent", 0, 10, "Processing fee %"],
      ["agentCommissionPercent", 0, 25, "Agent commission %"],
      ["latePenaltyRatePerMonth", 0, 24, "Late penalty rate"],
    ];

    for (const [key, min, max, label] of numericFields) {
      if (req.body[key] !== undefined) {
        const val = Number(req.body[key]);
        if (!Number.isFinite(val) || val < min || val > max) {
          return res.status(400).json({
            success: false,
            message: `${label} must be between ${min}% and ${max}%`,
          });
        }
        product[key] = val;
      }
    }

    if (req.body.productName !== undefined && String(req.body.productName).trim()) {
      product.productName = String(req.body.productName).trim();
    }

    await product.save();
    return res.status(200).json({
      success: true,
      message: "Loan product updated successfully",
      data: product,
    });
  } catch (error) {
    console.error("Update loan product error:", error);
    return res.status(500).json({ success: false, message: "Failed to update loan product" });
  }
};

export const updateLoanProductStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!mongoose.Types.ObjectId.isValid(id) || !["active", "inactive"].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid product ID or status" });
    }
    const product = await LoanProduct.findByIdAndUpdate(
      id,
      { $set: { status } },
      { new: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, message: "Loan product not found" });
    }
    return res.status(200).json({ success: true, data: product });
  } catch (error) {
    console.error("Update loan product error:", error);
    return res.status(500).json({ success: false, message: "Failed to update loan product" });
  }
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

const parseOriginationDetails = ({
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
    (!Number.isFinite(parsedExperience) || parsedExperience < 0 || parsedExperience > 70)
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
        error: "Guarantor full name and relationship are required when adding a guarantor.",
      };
    }
    const gPhone = String(guarantor?.phone || "").trim().slice(0, 15);
    if (gPhone && !/^[6-9]\d{9}$/.test(gPhone)) {
      return { error: "Guarantor phone must be a valid 10-digit Indian mobile number." };
    }
    const gPan = String(guarantor?.panNumber || "").trim().toUpperCase().slice(0, 10);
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
      summaryText = `${cleanCollateral.vehicleMakeModel}${cleanCollateral.vehicleRegistrationNo
        ? ` (${cleanCollateral.vehicleRegistrationNo})`
        : ""
        }`;
    }
  } else {
    const assetDesc = String(collateral?.assetDescription || "").trim().slice(0, 250);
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

// ===================== LOANS =====================

export const applyForLoan = async (req, res) => {
  const savedStorageKeys = [];
  try {
    const {
      customerId,
      loanProductId,
      loanType,
      repaymentFrequency,
      installmentsCount,
      groupName = "",
      groupMemberIds = [],
      disbursementAccountId,
      principalAmount,
      interestRate,
      tenureMonths,
      processingFeePercent = 1.0,
      latePenaltyRatePerMonth = 2.0,
      foreclosureChargePercent = 2.0,
      monthlyIncome,
      existingMonthlyObligations = 0,
      purpose,
      collateralDetails,
      employmentProfile,
      guarantor,
      collateral,
      autoDebitEnabled = false,
      documents = [],
    } = req.body;

    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ success: false, message: "Valid customer ID is required" });
    }
    if (loanProductId && !mongoose.Types.ObjectId.isValid(loanProductId)) {
      return res.status(400).json({ success: false, message: "Invalid loan product ID" });
    }

    let principalPaise;
    let monthlyIncomePaise;
    let existingObligationsPaise = 0;

    try {
      principalPaise = rupeesToPaise(principalAmount);
      monthlyIncomePaise = rupeesToPaise(monthlyIncome);
      if (Number(existingMonthlyObligations) > 0) {
        existingObligationsPaise = rupeesToPaise(existingMonthlyObligations);
      }
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    const parsedInstallments = Number.parseInt(
      installmentsCount ?? tenureMonths,
      10
    );

    const [customer, product] = await Promise.all([
      Customer.findOne({ _id: customerId, status: "active" }),
      loanProductId
        ? LoanProduct.findOne({ _id: loanProductId, status: "active" })
        : Promise.resolve(null),
    ]);

    if (!customer) {
      return res.status(404).json({ success: false, message: "Active customer not found" });
    }
    if (customer.membershipStatus !== "active") {
      return res.status(400).json({
        success: false,
        message: "Active paid membership (₹200) is required before applying for a loan",
      });
    }
    if (customer.kycStatus !== "verified") {
      return res.status(400).json({
        success: false,
        message: "Customer KYC must be verified before applying for a loan",
      });
    }
    if (loanProductId && !product) {
      return res.status(404).json({ success: false, message: "Active loan product not found" });
    }

    const resolvedLoanType = String(
      loanType || product?.loanType || ""
    )
      .trim()
      .toLowerCase();
    if (!["personal", "group", "business"].includes(resolvedLoanType)) {
      return res.status(400).json({
        success: false,
        message: "Loan type must be personal, group, or business.",
      });
    }

    const allowedFrequencies =
      LOAN_TYPE_ALLOWED_FREQUENCIES[resolvedLoanType] || ["monthly"];
    const resolvedFrequency = String(
      repaymentFrequency || allowedFrequencies[0]
    )
      .trim()
      .toLowerCase();

    if (
      !REPAYMENT_FREQUENCIES.includes(resolvedFrequency) ||
      !allowedFrequencies.includes(resolvedFrequency)
    ) {
      return res.status(400).json({
        success: false,
        message: `Invalid repayment frequency '${resolvedFrequency}' for ${resolvedLoanType} loan. Allowed: ${allowedFrequencies.join(", ")}.`,
      });
    }

    if (
      !Number.isInteger(parsedInstallments) ||
      parsedInstallments < 1 ||
      parsedInstallments > 1825
    ) {
      return res.status(400).json({
        success: false,
        message: "Installments count must be an integer between 1 and 1825.",
      });
    }

    if (product) {
      if (
        principalPaise < product.minAmountPaise ||
        principalPaise > product.maxAmountPaise
      ) {
        return res.status(400).json({
          success: false,
          message: `Loan amount must be between ₹${paiseToRupees(product.minAmountPaise)} and ₹${paiseToRupees(product.maxAmountPaise)}`,
        });
      }
    }

    let resolvedGroupMembers = [];
    const cleanGroupName = String(groupName || "").trim().slice(0, 120);

    if (resolvedLoanType === "group") {
      const rawIds = [
        String(customerId),
        ...(Array.isArray(groupMemberIds) ? groupMemberIds.map(String) : []),
      ];
      const uniqueIds = Array.from(new Set(rawIds.filter(Boolean)));

      if (uniqueIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
        return res.status(400).json({
          success: false,
          message: "One or more selected group member IDs are invalid.",
        });
      }

      if (uniqueIds.length < 3) {
        return res.status(400).json({
          success: false,
          message: "Group loan requires at least 3 distinct existing CBS members.",
        });
      }

      const memberDocs = await Customer.find({
        _id: { $in: uniqueIds },
      })
        .select("_id customerCode fullName status membershipStatus kycStatus")
        .lean();

      if (memberDocs.length !== uniqueIds.length) {
        return res.status(404).json({
          success: false,
          message: "One or more selected group members were not found.",
        });
      }

      for (const m of memberDocs) {
        if (m.status !== "active") {
          return res.status(400).json({
            success: false,
            message: `Group member ${m.fullName} (${m.customerCode}) must be active.`,
          });
        }
        if (m.membershipStatus !== "active") {
          return res.status(400).json({
            success: false,
            message: `Group member ${m.fullName} (${m.customerCode}) must have active membership.`,
          });
        }
        if (m.kycStatus !== "verified") {
          return res.status(400).json({
            success: false,
            message: `Group member ${m.fullName} (${m.customerCode}) must have verified KYC.`,
          });
        }
      }

      resolvedGroupMembers = uniqueIds;
    }

    let disbursementAccount = null;
    if (disbursementAccountId) {
      if (!mongoose.Types.ObjectId.isValid(disbursementAccountId)) {
        return res.status(400).json({ success: false, message: "Invalid disbursement account ID" });
      }
      disbursementAccount = await Account.findOne({
        _id: disbursementAccountId,
        customer: customer._id,
        status: "active",
      });
      if (!disbursementAccount) {
        return res.status(404).json({
          success: false,
          message: "Active customer disbursement account not found",
        });
      }
    }

    let resolvedInterestRate = product?.interestRate;
    if (
      interestRate !== undefined &&
      interestRate !== "" &&
      interestRate !== null
    ) {
      const parsedRate = Number(interestRate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 48) {
        return res.status(400).json({
          success: false,
          message: "Interest rate must be between 0% and 48% p.a.",
        });
      }
      resolvedInterestRate = parsedRate;
    }
    if (!Number.isFinite(resolvedInterestRate)) {
      return res.status(400).json({
        success: false,
        message: "Annual interest rate (% p.a.) is required.",
      });
    }

    const parsedFeePct = Number(
      product ? product.processingFeePercent : processingFeePercent
    );
    if (!Number.isFinite(parsedFeePct) || parsedFeePct < 0 || parsedFeePct > 10) {
      return res.status(400).json({
        success: false,
        message: "Processing fee percentage must be between 0% and 10%.",
      });
    }

    const parsedPenaltyPct = Number(
      product ? product.latePenaltyRatePerMonth : latePenaltyRatePerMonth
    );
    if (
      !Number.isFinite(parsedPenaltyPct) ||
      parsedPenaltyPct < 0 ||
      parsedPenaltyPct > 24
    ) {
      return res.status(400).json({
        success: false,
        message: "Late penalty rate must be between 0% and 24% per month.",
      });
    }

    const parsedForeclosurePct = Number(
      product ? product.foreclosureChargePercent : foreclosureChargePercent
    );
    if (
      !Number.isFinite(parsedForeclosurePct) ||
      parsedForeclosurePct < 0 ||
      parsedForeclosurePct > 10
    ) {
      return res.status(400).json({
        success: false,
        message: "Foreclosure charge must be between 0% and 10%.",
      });
    }

    const emiCalc = calculateReducingBalanceEMI({
      principalPaise,
      annualRatePercent: resolvedInterestRate,
      installmentsCount: parsedInstallments,
      repaymentFrequency: resolvedFrequency,
    });

    const eligibility = assessLoanEligibility({
      customer,
      monthlyIncomePaise,
      existingObligationsPaise,
      proposedEmiPaise: emiCalc.emiPaise,
      repaymentFrequency: resolvedFrequency,
    });

    if (!eligibility.eligible) {
      return res.status(400).json({
        success: false,
        message: eligibility.reasons.join("; "),
        eligibility,
      });
    }

    const processingFeePaise = Math.round(
      principalPaise * (parsedFeePct / 100)
    );

    const origination = parseOriginationDetails({
      product,
      loanType: resolvedLoanType,
      principalPaise,
      employmentProfile,
      guarantor,
      collateral,
      collateralDetails,
    });

    if (origination.error) {
      return res.status(400).json({ success: false, message: origination.error });
    }

    const loanNumber = buildCode("LN");
    const sanitizedDocs = [];
    const docList = Array.isArray(documents) ? documents.slice(0, 10) : [];

    for (const d of docList) {
      const docType = String(d?.documentType || "").trim().slice(0, 60);
      const rawDocNumber = String(d?.documentNumber || "").trim();
      const docNumber = (
        rawDocNumber ||
        (d?.contentBase64 ? String(d?.fileName || "Attached Document").trim() : "")
      ).slice(0, 80);
      if (!docType || !docNumber) continue;

      const entry = {
        documentType: docType,
        documentNumber: docNumber,
        verified: false,
      };

      if (d?.contentBase64) {
        const saved = await saveEncryptedKycDocument({
          customerCode: loanNumber,
          fileName: d.fileName || `${docType}.pdf`,
          mimeType: d.mimeType,
          contentBase64: d.contentBase64,
        });
        savedStorageKeys.push(saved.storageKey);
        entry.fileName = saved.fileName;
        entry.mimeType = saved.mimeType;
        entry.storageKey = saved.storageKey;
        entry.uploadedBy = req.user._id;
        entry.uploadedAt = new Date();
      }

      sanitizedDocs.push(entry);
    }

    const derivedTenureMonths = estimateTenureMonths(
      parsedInstallments,
      resolvedFrequency
    );

    const loan = await Loan.create({
      loanNumber,
      customer: customer._id,
      branch: customer.homeBranch || null,
      disbursementAccount: disbursementAccount?._id || null,
      loanProduct: product?._id || null,
      loanType: resolvedLoanType,
      repaymentFrequency: resolvedFrequency,
      installmentsCount: parsedInstallments,
      groupName: resolvedLoanType === "group" ? cleanGroupName : "",
      groupMembers: resolvedGroupMembers,
      principalAmount: paiseToRupees(principalPaise),
      principalPaise,
      interestRate: resolvedInterestRate,
      tenureMonths: derivedTenureMonths,
      processingFeePercent: parsedFeePct,
      foreclosureChargePercent: parsedForeclosurePct,
      processingFeePaise,
      latePenaltyRatePerMonth: parsedPenaltyPct,
      emiAmount: paiseToRupees(emiCalc.emiPaise),
      emiPaise: emiCalc.emiPaise,
      totalInterestPaise: emiCalc.totalInterestPaise,
      totalPayablePaise: emiCalc.totalPayablePaise,
      outstandingPrincipalPaise: principalPaise,
      outstandingPrincipal: paiseToRupees(principalPaise),
      monthlyIncomePaise,
      existingObligationsPaise,
      eligibilitySummary: eligibility,
      employmentProfile: origination.employmentProfile,
      guarantor: origination.guarantor,
      collateral: origination.collateral,
      purpose: purpose?.trim() || "",
      collateralDetails: origination.collateralDetails,
      documents: sanitizedDocs,
      emiSchedule: emiCalc.schedule,
      autoDebitEnabled: Boolean(autoDebitEnabled && disbursementAccount),
      status: "applied",
      appliedBy: req.user._id,
    });

    const populated = await Loan.findById(loan._id).populate(LOAN_POPULATE);

    return res.status(201).json({
      success: true,
      message: "Loan application submitted successfully",
      data: populated,
    });
  } catch (error) {
    for (const key of savedStorageKeys) {
      await deleteEncryptedKycDocument(key).catch(() => { });
    }
    console.error("Apply loan error:", error);
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to submit loan application",
    });
  }
};

export const getLoans = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const { status, loanType, customerId, search, assetClassification } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (loanType) filter.loanType = loanType;
    if (assetClassification) filter.assetClassification = assetClassification;
    if (customerId) {
      if (!mongoose.Types.ObjectId.isValid(customerId)) {
        return res.status(400).json({ success: false, message: "Invalid customer ID" });
      }
      filter.customer = customerId;
    }

    if (search?.trim()) {
      const escaped = search.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [{ loanNumber: { $regex: escaped, $options: "i" } }];
    }

    const [loans, total, summaryAgg] = await Promise.all([
      Loan.find(filter)
        .populate(LOAN_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Loan.countDocuments(filter),
      Loan.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            applied: { $sum: { $cond: [{ $eq: ["$status", "applied"] }, 1, 0] } },
            approved: { $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] } },
            disbursed: { $sum: { $cond: [{ $eq: ["$status", "disbursed"] }, 1, 0] } },
            rejected: { $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] } },
            closed: { $sum: { $cond: [{ $eq: ["$status", "closed"] }, 1, 0] } },
            outstandingPrincipalPaise: {
              $sum: {
                $cond: [
                  { $eq: ["$status", "disbursed"] },
                  "$outstandingPrincipalPaise",
                  0,
                ],
              },
            },
            overdueLoans: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "disbursed"] },
                      {
                        $gt: [
                          {
                            $size: {
                              $filter: {
                                input: { $ifNull: ["$emiSchedule", []] },
                                as: "inst",
                                cond: { $eq: ["$$inst.status", "overdue"] },
                              },
                            },
                          },
                          0,
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            smaLoans: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "disbursed"] },
                      { $in: ["$assetClassification", ["sma_0", "sma_1", "sma_2"]] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            npaLoans: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "disbursed"] },
                      { $eq: ["$assetClassification", "npa"] },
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
      total: rawSummary.total ?? 0,
      applied: rawSummary.applied ?? 0,
      approved: rawSummary.approved ?? 0,
      disbursed: rawSummary.disbursed ?? 0,
      rejected: rawSummary.rejected ?? 0,
      closed: rawSummary.closed ?? 0,
      outstandingPrincipal: (rawSummary.outstandingPrincipalPaise ?? 0) / 100,
      overdueLoans: rawSummary.overdueLoans ?? 0,
      smaLoans: rawSummary.smaLoans ?? 0,
      npaLoans: rawSummary.npaLoans ?? 0,
    };

    return res.status(200).json({
      success: true,
      data: loans,
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get loans error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch loans" });
  }
};

export const getLoanById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }
    const loan = await Loan.findById(req.params.id).populate(LOAN_POPULATE);
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }
    return res.status(200).json({ success: true, data: loan });
  } catch (error) {
    console.error("Get loan error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch loan" });
  }
};

export const verifyLoanDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { index, docId } = req.body;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }
    const loan = await Loan.findById(id);
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }

    let doc = null;
    if (docId && mongoose.Types.ObjectId.isValid(docId)) {
      doc = loan.documents.id(docId);
    } else {
      const idx = Number.parseInt(index, 10);
      if (Number.isInteger(idx) && loan.documents[idx]) {
        doc = loan.documents[idx];
      }
    }

    if (!doc) {
      return res.status(400).json({ success: false, message: "Document not found" });
    }
    doc.verified = true;
    const now = new Date();
    const dpdInfo = classifyLoanDpdAndAsset({
      emiSchedule: loan.emiSchedule,
      asOfDate: now,
    });
    loan.dpd = dpdInfo.dpd;
    loan.assetClassification = dpdInfo.assetClassification;
    loan.lastEodEvaluatedAt = now;
    if (dpdInfo.isNpa && !loan.npaMarkedAt) loan.npaMarkedAt = now;

    await loan.save();
    const populated = await Loan.findById(id).populate(LOAN_POPULATE);
    return res.status(200).json({ success: true, data: populated });
  } catch (error) {
    console.error("Verify document error:", error);
    return res.status(500).json({ success: false, message: "Failed to verify document" });
  }
};

export const uploadLoanDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      documentType,
      documentNumber,
      fileName,
      mimeType,
      contentBase64,
    } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }
    if (!documentType?.trim() || !documentNumber?.trim() || !contentBase64) {
      return res.status(400).json({
        success: false,
        message: "documentType, documentNumber, and file contentBase64 are required",
      });
    }

    const loan = await Loan.findById(id);
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }

    const saved = await saveEncryptedKycDocument({
      customerCode: loan.loanNumber,
      fileName: fileName || `${documentType.trim()}.pdf`,
      mimeType,
      contentBase64,
    });

    loan.documents.push({
      documentType: documentType.trim().slice(0, 60),
      documentNumber: documentNumber.trim().slice(0, 80),
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      storageKey: saved.storageKey,
      uploadedBy: req.user._id,
      uploadedAt: new Date(),
      verified: false,
    });

    const now = new Date();
    const dpdInfo = classifyLoanDpdAndAsset({
      emiSchedule: loan.emiSchedule,
      asOfDate: now,
    });
    loan.dpd = dpdInfo.dpd;
    loan.assetClassification = dpdInfo.assetClassification;
    loan.lastEodEvaluatedAt = now;
    if (dpdInfo.isNpa && !loan.npaMarkedAt) loan.npaMarkedAt = now;

    await loan.save();
    const populated = await Loan.findById(id).populate(LOAN_POPULATE);
    return res.status(201).json({
      success: true,
      message: "Loan document encrypted and uploaded",
      data: populated,
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to upload loan document",
    });
  }
};

export const getLoanDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(docId)) {
      return res.status(400).json({ success: false, message: "Invalid loan or document ID" });
    }

    const loan = await Loan.findById(id).select("+documents.storageKey");
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }

    const doc = loan.documents.id(docId);
    if (!doc || !doc.storageKey) {
      return res.status(404).json({ success: false, message: "Stored document file not found" });
    }

    const fileBuf = await readEncryptedKycDocument(doc.storageKey);
    res.locals.auditRead = true;
    res.locals.auditMetadata = {
      loanNumber: loan.loanNumber,
      docId,
      documentType: doc.documentType,
    };

    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${doc.fileName || "loan-document"}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(fileBuf);
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: "Stored loan document could not be retrieved",
    });
  }
};

export const approveLoan = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }

    const isSuperAdmin = req.user.role === "super_admin";

    const loan = await Loan.findOneAndUpdate(
      {
        _id: id,
        status: "applied",
        ...(!isSuperAdmin ? { appliedBy: { $ne: req.user._id } } : {}),
      },
      {
        $set: {
          status: "approved",
          approvedBy: req.user._id,
          approvedAt: new Date(),
        },
      },
      { new: true }
    ).populate(LOAN_POPULATE);

    if (!loan) {
      const existing = await Loan.findById(id);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Loan not found" });
      }
      if (
        !isSuperAdmin &&
        existing.appliedBy.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot approve your own loan application",
        });
      }
      return res.status(409).json({
        success: false,
        message: "Loan is not in applied status",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Loan approved successfully",
      data: loan,
    });
  } catch (error) {
    console.error("Approve loan error:", error);
    return res.status(500).json({ success: false, message: "Failed to approve loan" });
  }
};

export const rejectLoan = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }
    if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
      return res.status(400).json({ success: false, message: "Rejection reason is required" });
    }

    const isSuperAdmin = req.user.role === "super_admin";

    const loan = await Loan.findOneAndUpdate(
      {
        _id: id,
        status: "applied",
        ...(!isSuperAdmin ? { appliedBy: { $ne: req.user._id } } : {}),
      },
      {
        $set: {
          status: "rejected",
          rejectedBy: req.user._id,
          rejectedAt: new Date(),
          rejectionReason: rejectionReason.trim().slice(0, 500),
        },
      },
      { new: true }
    ).populate(LOAN_POPULATE);

    if (!loan) {
      const existing = await Loan.findById(id);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Loan not found" });
      }
      if (
        !isSuperAdmin &&
        existing.appliedBy.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot reject your own loan application",
        });
      }
      return res.status(409).json({ success: false, message: "Loan is not in applied status" });
    }

    return res.status(200).json({
      success: true,
      message: "Loan rejected successfully",
      data: loan,
    });
  } catch (error) {
    console.error("Reject loan error:", error);
    return res.status(500).json({ success: false, message: "Failed to reject loan" });
  }
};

// DISBURSE APPROVED LOAN (ATOMIC LEDGER + GL POSTING)
export const disburseLoan = async (req, res) => {
  const { id } = req.params;
  const { disbursementAccountId } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid loan ID" });
  }

  const session = await mongoose.startSession();

  try {
    let disbursedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({
        _id: id,
        status: "approved",
        disbursementTransaction: null,
      }).session(session);

      if (!loan) {
        const existing = await Loan.findById(id).session(session);
        if (!existing) throw new LedgerError("Loan not found", 404);
        if (existing.status === "disbursed" || existing.disbursementTransaction) {
          throw new LedgerError("Loan has already been disbursed", 409);
        }
        throw new LedgerError("Only approved loans can be disbursed", 409);
      }

      const targetAccountId = disbursementAccountId || loan.disbursementAccount;
      let targetAccount = null;

      if (targetAccountId) {
        if (!mongoose.Types.ObjectId.isValid(targetAccountId)) {
          throw new LedgerError("Invalid disbursement account ID", 400);
        }
        targetAccount = await Account.findOne({
          _id: targetAccountId,
          customer: loan.customer,
          status: "active",
        }).session(session);

        if (!targetAccount) {
          throw new LedgerError(
            "Active customer disbursement account not found",
            404
          );
        }
      }

      const freshSchedule = calculateReducingBalanceEMI({
        principalPaise: loan.principalPaise,
        annualRatePercent: loan.interestRate,
        installmentsCount: loan.installmentsCount || loan.tenureMonths,
        repaymentFrequency: loan.repaymentFrequency || "monthly",
        startDate: now,
      });

      const txRef = generateTransactionReference();
      let disbursementTxId = null;

      if (targetAccount) {
        const [tx] = await Transaction.create(
          [
            {
              referenceNumber: txRef,
              transactionType: "deposit",
              fromAccount: null,
              toAccount: targetAccount._id,
              amount: loan.principalAmount,
              amountPaise: loan.principalPaise,
              currency: "INR",
              description: `Loan disbursement (${loan.loanNumber})`,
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

        await LedgerEntry.create(
          [
            {
              transaction: tx._id,
              account: targetAccount._id,
              entryType: "credit",
              amountPaise: loan.principalPaise,
              currency: "INR",
              postedBy: req.user._id,
              postedAt: now,
            },
          ],
          { session }
        );

        disbursementTxId = tx._id;
      }

      // GL Double-Entry: Debit 1003 Loans Receivable / Credit 2001 Savings Liability (or 1001 Cash)
      const creditCode = targetAccount ? "2001" : "1001";
      const glMap = await loadSystemGLByCodes(
        ["1003", creditCode, "1001", "4003"],
        session
      );

      if (glMap) {
        await postJournalEntry({
          narration: `Loan disbursement (${loan.loanNumber})`,
          lines: [
            {
              glAccount: glMap.get("1003"),
              entryType: "debit",
              amountPaise: loan.principalPaise,
              description: `Principal receivable for ${loan.loanNumber}`,
            },
            {
              glAccount: glMap.get(creditCode),
              entryType: "credit",
              amountPaise: loan.principalPaise,
              description: targetAccount
                ? `Credited to ${targetAccount.accountNumber}`
                : `Cash disbursement for ${loan.loanNumber}`,
            },
          ],
          postedBy: req.user._id,
          sourceModule: "transaction",
          referenceId: disbursementTxId || loan._id,
          referenceNumber: txRef,
          session,
        });

        if (loan.processingFeePaise > 0) {
          await postJournalEntry({
            narration: `Loan processing fee (${loan.loanNumber})`,
            lines: [
              {
                glAccount: glMap.get("1001"),
                entryType: "debit",
                amountPaise: loan.processingFeePaise,
                description: `Processing fee collected for ${loan.loanNumber}`,
              },
              {
                glAccount: glMap.get("4003"),
                entryType: "credit",
                amountPaise: loan.processingFeePaise,
                description: `Processing fee income (${loan.loanNumber})`,
              },
            ],
            postedBy: req.user._id,
            sourceModule: "transaction",
            referenceId: loan._id,
            referenceNumber: loan.loanNumber,
            session,
          });
        }
      }

      loan.disbursementAccount = targetAccount?._id || null;
      loan.emiSchedule = freshSchedule.schedule;
      loan.status = "disbursed";
      loan.disbursedBy = req.user._id;
      loan.disbursedAt = now;
      loan.disbursementTransaction = disbursementTxId || loan._id;
      await loan.save({ session });

      disbursedId = loan._id;
    });

    const populated = await Loan.findById(disbursedId).populate(LOAN_POPULATE);

    return res.status(200).json({
      success: true,
      message: "Loan disbursed and posted to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Disburse loan error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to disburse loan",
    });
  } finally {
    await session.endSession();
  }
};

// MARK OVERDUE EMIs & ASSESS PENALTY
export const markOverdueInstallments = async (req, res) => {
  try {
    const { id } = req.params;
    const { installmentNumber } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }

    const loan = await Loan.findById(id);
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }
    if (loan.status !== "disbursed") {
      return res.status(409).json({ success: false, message: "Loan is not active/disbursed" });
    }

    const now = new Date();
    let updatedCount = 0;

    for (const inst of loan.emiSchedule) {
      if (inst.status === "paid") continue;

      const targeted =
        installmentNumber !== undefined &&
        inst.installmentNumber === Number(installmentNumber);
      const pastDue =
        installmentNumber === undefined && new Date(inst.dueDate) < now;

      if (targeted || pastDue) {
        inst.status = "overdue";
        // For targeted test or actual overdue days, ensure at least 15 days penalty if dueDate isn't past yet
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

    const dpdInfo = classifyLoanDpdAndAsset({
      emiSchedule: loan.emiSchedule,
      asOfDate: now,
    });
    loan.dpd = dpdInfo.dpd;
    loan.assetClassification = dpdInfo.assetClassification;
    loan.lastEodEvaluatedAt = now;
    if (dpdInfo.isNpa && !loan.npaMarkedAt) loan.npaMarkedAt = now;

    await loan.save();
    const populated = await Loan.findById(id).populate(LOAN_POPULATE);

    return res.status(200).json({
      success: true,
      message: `Updated ${updatedCount} overdue installment(s)`,
      data: populated,
    });
  } catch (error) {
    console.error("Mark overdue error:", error);
    return res.status(500).json({ success: false, message: "Failed to update overdue EMIs" });
  }
};

// REPAY LOAN EMI (ATOMIC LEDGER & GL SPLIT: PENALTY + INTEREST + PRINCIPAL)
export const repayLoanInstallment = async (req, res) => {
  const { id } = req.params;
  const { installmentNumber, paymentMode = "cash" } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid loan ID" });
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    return res.status(400).json({ success: false, message: "Invalid payment mode" });
  }

  const rawIdempotencyKey =
    req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  let idempotencyKey;

  if (
    rawIdempotencyKey !== undefined &&
    rawIdempotencyKey !== null &&
    String(rawIdempotencyKey).trim() !== ""
  ) {
    idempotencyKey = String(rawIdempotencyKey).trim();
    const existingRepay = await LoanRepayment.findOne({ idempotencyKey });
    if (existingRepay) {
      return res.status(200).json({
        success: true,
        idempotentReplay: true,
        message: "Repayment already recorded",
        data: existingRepay,
      });
    }
  }

  const session = await mongoose.startSession();

  try {
    let repaymentDoc = null;
    let updatedLoan = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({
        _id: id,
        status: "disbursed",
      }).session(session);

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

      let debitTxId = null;
      let debitAccount = null;

      if (paymentMode === "account_debit") {
        if (!loan.disbursementAccount) {
          throw new LedgerError(
            "No linked customer account for account debit repayment",
            400
          );
        }
        debitAccount = await Account.findOne({
          _id: loan.disbursementAccount,
          status: "active",
        }).session(session);

        if (!debitAccount) {
          throw new LedgerError("Linked customer account is not active", 400);
        }

        const availablePaise = await getAccountBalancePaise(
          debitAccount._id,
          session
        );
        if (availablePaise < totalDuePaise) {
          throw new LedgerError(
            "Insufficient customer account balance for EMI repayment",
            400
          );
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
              description: `Loan EMI #${inst.installmentNumber} repayment (${loan.loanNumber})`,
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

        await LedgerEntry.create(
          [
            {
              transaction: tx._id,
              account: debitAccount._id,
              entryType: "debit",
              amountPaise: totalDuePaise,
              currency: "INR",
              postedBy: req.user._id,
              postedAt: now,
            },
          ],
          { session }
        );

        debitTxId = tx._id;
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
            description: `EMI #${inst.installmentNumber} collection (${loan.loanNumber})`,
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
          narration: `Loan EMI #${inst.installmentNumber} repayment (${loan.loanNumber})`,
          lines,
          postedBy: req.user._id,
          sourceModule: "transaction",
          referenceId: debitTxId || loan._id,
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
        loan.closedBy = req.user._id;
        loan.dpd = 0;
        loan.assetClassification = "standard";
        loan.npaMarkedAt = null;
      } else {
        const dpdInfo = classifyLoanDpdAndAsset({
          emiSchedule: loan.emiSchedule,
          asOfDate: now,
        });
        loan.dpd = dpdInfo.dpd;
        loan.assetClassification = dpdInfo.assetClassification;
        if (!dpdInfo.isNpa) loan.npaMarkedAt = null;
      }

      await loan.save({ session });

      const [repay] = await LoanRepayment.create(
        [
          {
            receiptNumber: buildCode("LRCP"),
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
            collectedBy: req.user._id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoan = loan._id;
    });

    const populatedLoan = await Loan.findById(updatedLoan).populate(LOAN_POPULATE);

    return res.status(201).json({
      success: true,
      message: "Loan EMI repayment posted successfully",
      data: {
        repayment: repaymentDoc,
        loan: populatedLoan,
      },
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Repay loan error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to process loan repayment",
    });
  } finally {
    await session.endSession();
  }
};

export const getLoanRepayments = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }
    const repayments = await LoanRepayment.find({ loan: req.params.id })
      .populate("collectedBy", "name employeeId")
      .sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: repayments });
  } catch (error) {
    console.error("Get loan repayments error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch repayments" });
  }
};

const postLoanCollectionAccounting = async ({
  loan,
  paymentMode,
  totalDuePaise,
  principalPaidPaise,
  interestPaidPaise,
  feeOrPenaltyPaise,
  description,
  narration,
  userId,
  now,
  session,
}) => {
  let debitTxId = null;

  if (paymentMode === "account_debit") {
    if (!loan.disbursementAccount) {
      throw new LedgerError(
        "No linked customer account for account debit collection",
        400
      );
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
      throw new LedgerError(
        "Insufficient customer account balance for loan payment",
        400
      );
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
        description,
      },
    ];
    if (principalPaidPaise > 0) {
      lines.push({
        glAccount: glMap.get("1003"),
        entryType: "credit",
        amountPaise: principalPaidPaise,
        description: `Principal collection (${loan.loanNumber})`,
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
        description: `Loan fee / penalty income (${loan.loanNumber})`,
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

// GET LIVE FORECLOSURE PAYOFF QUOTE
export const getForeclosureQuote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }

    const loan = await Loan.findById(id).populate("loanProduct", "foreclosureChargePercent");
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }
    if (loan.status !== "disbursed") {
      return res.status(409).json({
        success: false,
        message: "Foreclosure quote is only available for active disbursed loans",
      });
    }

    const canWaive = (ROLE_PERMISSIONS[req.user?.role] || []).includes(
      PERMISSIONS.LOAN_APPROVE
    );
    const waiveRequested = req.query.waiveFee === "true";
    const waiveForeclosureFee = Boolean(waiveRequested && canWaive);

    const quote = calculateForeclosureQuote({
      loan,
      foreclosureChargePercent:
        loan.foreclosureChargePercent ??
        loan.loanProduct?.foreclosureChargePercent ??
        2.0,
      waiveForeclosureFee,
    });

    return res.status(200).json({
      success: true,
      data: {
        ...quote,
        outstandingPrincipal: paiseToRupees(quote.outstandingPrincipalPaise),
        accruedInterest: paiseToRupees(quote.accruedInterestPaise),
        unpaidPenalty: paiseToRupees(quote.unpaidPenaltyPaise),
        foreclosureCharge: paiseToRupees(quote.foreclosureChargePaise),
        totalPayable: paiseToRupees(quote.totalPayablePaise),
        canWaiveFee: canWaive,
      },
    });
  } catch (error) {
    console.error("Foreclosure quote error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to calculate foreclosure quote",
    });
  }
};

// PART-PREPAYMENT (REDUCE TENURE OR REDUCE EMI)
export const partPrepayLoan = async (req, res) => {
  const { id } = req.params;
  const {
    amount,
    paymentMode = "cash",
    mode = "reduce_tenure",
  } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid loan ID" });
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    return res.status(400).json({ success: false, message: "Invalid payment mode" });
  }
  if (!["reduce_tenure", "reduce_emi"].includes(mode)) {
    return res.status(400).json({ success: false, message: "Invalid prepayment recalculation mode" });
  }

  let prepaymentPaise;
  try {
    prepaymentPaise = rupeesToPaise(amount);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const rawIdempotencyKey =
    req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  let idempotencyKey;
  if (rawIdempotencyKey && String(rawIdempotencyKey).trim() !== "") {
    idempotencyKey = String(rawIdempotencyKey).trim();
    const existing = await LoanRepayment.findOne({ idempotencyKey });
    if (existing) {
      return res.status(200).json({
        success: true,
        idempotentReplay: true,
        message: "Part-prepayment already recorded",
        data: existing,
      });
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
        userId: req.user._id,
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
            receiptNumber: buildCode("LPRE"),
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
            collectedBy: req.user._id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoanId = loan._id;
    });

    const populatedLoan = await Loan.findById(updatedLoanId).populate(LOAN_POPULATE);
    return res.status(201).json({
      success: true,
      message: "Part-prepayment applied and EMI schedule recalculated",
      data: { repayment: repaymentDoc, loan: populatedLoan },
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Part-prepay loan error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to process part-prepayment",
    });
  } finally {
    await session.endSession();
  }
};

// FORECLOSE LOAN (EARLY FULL PAYOFF + CLOSURE)
export const forecloseLoan = async (req, res) => {
  const { id } = req.params;
  const { paymentMode = "cash", waiveFee = false } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid loan ID" });
  }
  if (!["cash", "account_debit", "transfer"].includes(paymentMode)) {
    return res.status(400).json({ success: false, message: "Invalid payment mode" });
  }

  const canWaive = (ROLE_PERMISSIONS[req.user?.role] || []).includes(
    PERMISSIONS.LOAN_APPROVE
  );
  if (waiveFee && !canWaive) {
    return res.status(403).json({
      success: false,
      message: "Only loan approvers can waive foreclosure charges",
    });
  }

  const rawIdempotencyKey =
    req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  let idempotencyKey;
  if (rawIdempotencyKey && String(rawIdempotencyKey).trim() !== "") {
    idempotencyKey = String(rawIdempotencyKey).trim();
    const existing = await LoanRepayment.findOne({ idempotencyKey });
    if (existing) {
      return res.status(200).json({
        success: true,
        idempotentReplay: true,
        message: "Loan foreclosure already posted",
        data: existing,
      });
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
        userId: req.user._id,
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
      loan.closedBy = req.user._id;
      loan.dpd = 0;
      loan.assetClassification = "standard";
      loan.npaMarkedAt = null;
      await loan.save({ session });

      const [repay] = await LoanRepayment.create(
        [
          {
            receiptNumber: buildCode("LFRC"),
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
            collectedBy: req.user._id,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session }
      );

      repaymentDoc = repay;
      updatedLoanId = loan._id;
    });

    const populatedLoan = await Loan.findById(updatedLoanId).populate(LOAN_POPULATE);
    return res.status(201).json({
      success: true,
      message: "Loan foreclosed and closed successfully",
      data: { repayment: repaymentDoc, loan: populatedLoan },
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Foreclose loan error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to foreclose loan",
    });
  } finally {
    await session.endSession();
  }
};

// TOGGLE STANDING INSTRUCTION (SI) AUTO-DEBIT
export const toggleLoanAutoDebit = async (req, res) => {
  try {
    const { id } = req.params;
    const { enabled } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan ID" });
    }

    const loan = await Loan.findById(id);
    if (!loan) {
      return res.status(404).json({ success: false, message: "Loan not found" });
    }
    if (["rejected", "closed"].includes(loan.status)) {
      return res.status(409).json({
        success: false,
        message: "Cannot modify Standing Instruction on closed or rejected loans",
      });
    }

    const nextEnabled =
      typeof enabled === "boolean" ? enabled : !loan.autoDebitEnabled;

    if (nextEnabled && !loan.disbursementAccount) {
      return res.status(400).json({
        success: false,
        message: "Link a customer savings account before enabling SI Auto-Debit",
      });
    }

    loan.autoDebitEnabled = nextEnabled;
    await loan.save();

    const populated = await Loan.findById(id).populate(LOAN_POPULATE);
    return res.status(200).json({
      success: true,
      message: nextEnabled
        ? "Standing Instruction (SI) Auto-Debit enabled"
        : "Standing Instruction (SI) Auto-Debit paused",
      data: populated,
    });
  } catch (error) {
    console.error("Toggle auto-debit error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update Standing Instruction setting",
    });
  }
};

// RUN LOAN EOD JOB MANUALLY (SI AUTO-DEBIT + OVERDUE + DPD/NPA)
export const triggerLoanEod = async (req, res) => {
  try {
    const result = await runLoanEodJob({ triggeredByUserId: req.user._id });
    if (result.alreadyRunning) {
      return res.status(409).json({
        success: false,
        message: "Loan EOD job is already running",
      });
    }
    return res.status(200).json({
      success: true,
      message: `Loan EOD complete: ${result.autoDebitsSucceeded} SI auto-debit(s), ${result.overdueInstallmentsMarked} newly overdue, ${result.npaLoans} NPA.`,
      data: result,
    });
  } catch (error) {
    console.error("Trigger loan EOD error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to run Loan EOD job",
    });
  }
};
