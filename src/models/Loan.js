import mongoose from "mongoose";

const emiInstallmentSchema = new mongoose.Schema(
  {
    installmentNumber: { type: Number, required: true, min: 1 },
    dueDate: { type: Date, required: true },
    emiPaise: { type: Number, required: true, min: 1 },
    principalPaise: { type: Number, required: true, min: 0 },
    interestPaise: { type: Number, required: true, min: 0 },
    penaltyPaise: { type: Number, default: 0, min: 0 },
    paidAmountPaise: { type: Number, default: 0, min: 0 },
    remainingPrincipalPaise: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ["pending", "paid", "overdue"],
      default: "pending",
    },
    paidAt: { type: Date, default: null },
    reminderSentAt: { type: Date, default: null },
  },
  { _id: false }
);

const loanDocumentSchema = new mongoose.Schema(
  {
    documentType: { type: String, required: true, trim: true, maxlength: 60 },
    documentNumber: { type: String, required: true, trim: true, maxlength: 80 },
    fileName: { type: String, trim: true, maxlength: 140, default: "" },
    mimeType: { type: String, trim: true, maxlength: 80, default: "" },
    storageKey: { type: String, select: false, default: "" },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    uploadedAt: { type: Date, default: null },
    verified: { type: Boolean, default: false },
  },
  { _id: true }
);

const employmentProfileSchema = new mongoose.Schema(
  {
    employmentType: {
      type: String,
      enum: ["", "salaried", "self_employed", "business", "agriculture", "retired", "other"],
      default: "",
    },
    employerOrBusinessName: { type: String, trim: true, maxlength: 120, default: "" },
    designationOrNature: { type: String, trim: true, maxlength: 100, default: "" },
    workExperienceYears: { type: Number, min: 0, max: 70, default: null },
  },
  { _id: false }
);

const guarantorSchema = new mongoose.Schema(
  {
    hasGuarantor: { type: Boolean, default: false },
    fullName: { type: String, trim: true, maxlength: 100, default: "" },
    relationship: { type: String, trim: true, maxlength: 60, default: "" },
    phone: { type: String, trim: true, maxlength: 15, default: "" },
    panNumber: { type: String, trim: true, uppercase: true, maxlength: 10, default: "" },
    monthlyIncomePaise: { type: Number, min: 0, default: 0 },
    address: { type: String, trim: true, maxlength: 250, default: "" },
  },
  { _id: false }
);

const collateralSchema = new mongoose.Schema(
  {
    goldGrossWeightGrams: { type: Number, min: 0, default: null },
    goldNetWeightGrams: { type: Number, min: 0, default: null },
    goldPurityKarat: { type: Number, enum: [18, 20, 22, 24, null], default: null },
    goldRatePerGramPaise: { type: Number, min: 0, default: null },
    goldValuationPaise: { type: Number, min: 0, default: null },
    goldPacketNumber: { type: String, trim: true, maxlength: 60, default: "" },
    ltvPercent: { type: Number, min: 0, max: 500, default: null },

    vehicleMakeModel: { type: String, trim: true, maxlength: 120, default: "" },
    vehicleRegistrationNo: { type: String, trim: true, uppercase: true, maxlength: 30, default: "" },
    vehicleChassisNo: { type: String, trim: true, uppercase: true, maxlength: 50, default: "" },
    vehicleExShowroomPaise: { type: Number, min: 0, default: null },
    vehicleDownPaymentPaise: { type: Number, min: 0, default: null },
    dealerName: { type: String, trim: true, maxlength: 120, default: "" },

    assetDescription: { type: String, trim: true, maxlength: 250, default: "" },
    estimatedValuePaise: { type: Number, min: 0, default: null },
    registrationOrSerialNo: { type: String, trim: true, maxlength: 80, default: "" },
  },
  { _id: false }
);

const loanSchema = new mongoose.Schema(
  {
    loanNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },

    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    disbursementAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },

    loanProduct: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LoanProduct",
      required: false,
      default: null,
    },

    loanType: {
      type: String,
      enum: ["personal", "group", "business", "gold", "vehicle", "other"],
      required: true,
    },

    repaymentFrequency: {
      type: String,
      enum: ["monthly", "daily", "weekly", "fortnightly"],
      default: "monthly",
      index: true,
    },

    installmentsCount: {
      type: Number,
      min: 1,
      max: 1825,
      default: null,
    },

    groupName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    groupMembers: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Customer",
        },
      ],
      default: [],
    },

    principalAmount: { type: Number, required: true },
    principalPaise: {
      type: Number,
      required: true,
      min: 100,
      validate: { validator: Number.isInteger, message: "Must be integer paise" },
    },

    interestRate: { type: Number, required: true, min: 0, max: 48 },
    tenureMonths: { type: Number, required: true, min: 1, max: 360 },
    processingFeePercent: { type: Number, default: 1.0, min: 0, max: 10 },
    foreclosureChargePercent: { type: Number, default: 2.0, min: 0, max: 10 },
    processingFeePaise: { type: Number, default: 0, min: 0 },
    latePenaltyRatePerMonth: { type: Number, default: 2.0, min: 0 },

    emiAmount: { type: Number, required: true },
    emiPaise: { type: Number, required: true, min: 1 },
    totalInterestPaise: { type: Number, required: true, min: 0 },
    totalPayablePaise: { type: Number, required: true, min: 1 },

    outstandingPrincipalPaise: { type: Number, required: true, min: 0 },
    outstandingPrincipal: { type: Number, required: true, min: 0 },
    totalRepaidPaise: { type: Number, default: 0, min: 0 },
    totalPenaltyPaidPaise: { type: Number, default: 0, min: 0 },
    prepaidPrincipalPaise: { type: Number, default: 0, min: 0 },
    foreclosureChargePaise: { type: Number, default: 0, min: 0 },
    closureType: {
      type: String,
      enum: ["", "normal", "foreclosure"],
      default: "",
    },

    dpd: { type: Number, default: 0, min: 0, index: true },
    assetClassification: {
      type: String,
      enum: ["standard", "sma_0", "sma_1", "sma_2", "npa"],
      default: "standard",
      index: true,
    },
    npaMarkedAt: { type: Date, default: null },
    lastEodEvaluatedAt: { type: Date, default: null },

    autoDebitEnabled: { type: Boolean, default: false },
    autoDebitLastAttemptAt: { type: Date, default: null },
    autoDebitLastStatus: {
      type: String,
      enum: ["", "success", "insufficient_funds", "account_inactive", "error"],
      default: "",
    },
    autoDebitFailureCount: { type: Number, default: 0, min: 0 },
    autoDebitLastFailureReason: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    monthlyIncomePaise: { type: Number, required: true, min: 1 },
    existingObligationsPaise: { type: Number, default: 0, min: 0 },
    eligibilitySummary: {
      eligible: { type: Boolean, default: true },
      reasons: { type: [String], default: [] },
      maxEligibleEmiPaise: { type: Number, default: 0 },
    },

    employmentProfile: { type: employmentProfileSchema, default: () => ({}) },
    guarantor: { type: guarantorSchema, default: () => ({}) },
    collateral: { type: collateralSchema, default: () => ({}) },

    purpose: { type: String, trim: true, maxlength: 250, default: "" },
    collateralDetails: { type: String, trim: true, maxlength: 250, default: "" },
    documents: { type: [loanDocumentSchema], default: [] },
    emiSchedule: { type: [emiInstallmentSchema], default: [] },

    status: {
      type: String,
      enum: ["applied", "approved", "rejected", "disbursed", "closed"],
      default: "applied",
      index: true,
    },

    appliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: { type: Date, default: null },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, trim: true, maxlength: 500, default: "" },

    disbursedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    disbursedAt: { type: Date, default: null },
    disbursementTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    closedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

loanSchema.index({ customer: 1, status: 1, createdAt: -1 });

const Loan = mongoose.model("Loan", loanSchema, "cbs.loans");

export default Loan;
