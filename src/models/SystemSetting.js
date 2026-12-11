import mongoose from "mongoose";

const systemSettingSchema = new mongoose.Schema(
  {
    configKey: {
      type: String,
      default: "DEFAULT",
      unique: true,
      immutable: true,
    },

    institution: {
      bankName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 120,
        default: "Utkal Finance Nidhi Ltd.",
      },
      shortName: {
        type: String,
        required: true,
        trim: true,
        maxlength: 60,
        default: "Nidhi Bank",
      },
      registrationNumber: {
        type: String,
        trim: true,
        maxlength: 80,
        default: "NIDHI-CIN-U65999DL2026PLC0001",
      },
      defaultIfscPrefix: {
        type: String,
        uppercase: true,
        trim: true,
        match: [/^[A-Z]{4}$/, "IFSC prefix must be 4 uppercase letters"],
        default: "NIDH",
      },
      defaultCurrency: {
        type: String,
        default: "INR",
      },
      supportEmail: {
        type: String,
        lowercase: true,
        trim: true,
        match: [/^\S+@\S+\.\S+$/, "Please provide a valid support email"],
        default: "support@nidhibank.com",
      },
      supportPhone: {
        type: String,
        trim: true,
        match: [/^[6-9]\d{9}$/, "Please provide a valid 10-digit support phone"],
        default: "9876543210",
      },
      financialYearStartMonth: {
        type: Number,
        min: 1,
        max: 12,
        default: 4,
      },
    },

    limits: {
      dailyWithdrawalLimitPaise: {
        type: Number,
        min: 0,
        default: 20000000,
        validate: { validator: Number.isInteger, message: "Must be integer paise" },
      },
      maxSingleWithdrawalPaise: {
        type: Number,
        min: 0,
        default: 20000000,
        validate: { validator: Number.isInteger, message: "Must be integer paise" },
      },
      dailyTransferLimitPaise: {
        type: Number,
        min: 0,
        default: 50000000,
        validate: { validator: Number.isInteger, message: "Must be integer paise" },
      },
      maxSingleTransferPaise: {
        type: Number,
        min: 0,
        default: 50000000,
        validate: { validator: Number.isInteger, message: "Must be integer paise" },
      },
      minimumSavingsBalancePaise: {
        type: Number,
        min: 0,
        default: 100000,
        validate: { validator: Number.isInteger, message: "Must be integer paise" },
      },
      makerCheckerMandatory: {
        type: Boolean,
        default: true,
      },
    },

    rates: {
      savingsInterestRate: { type: Number, min: 0, max: 20, default: 4.0 },
      defaultFdInterestRate: { type: Number, min: 0, max: 30, default: 7.5 },
      defaultRdInterestRate: { type: Number, min: 0, max: 30, default: 7.0 },
      fdPrematurePenaltyRate: { type: Number, min: 0, max: 10, default: 1.0 },
      fdMinInterestDays: {
        type: Number,
        min: 0,
        max: 365,
        default: 7,
        validate: { validator: Number.isInteger, message: "Must be integer days" },
      },
      maxLoanFoirPercent: { type: Number, min: 10, max: 80, default: 50 },
      defaultLoanLatePenaltyRate: { type: Number, min: 0, max: 24, default: 2.0 },
    },

    compliance: {
      sessionTimeoutMinutes: {
        type: Number,
        min: 5,
        max: 1440,
        default: 60,
        validate: { validator: Number.isInteger, message: "Must be integer minutes" },
      },
      passwordMinLength: {
        type: Number,
        min: 6,
        max: 32,
        default: 6,
        validate: { validator: Number.isInteger, message: "Must be integer length" },
      },
      requireKycForLoans: { type: Boolean, default: true },
      requireKycForTermDeposits: { type: Boolean, default: false },
      maintenanceMode: { type: Boolean, default: false },
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

const SystemSetting = mongoose.model(
  "SystemSetting",
  systemSettingSchema,
  "cbs.systemsettings"
);

export default SystemSetting;
