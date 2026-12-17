import mongoose from "mongoose";

const fixedDepositSchema = new mongoose.Schema(
  {
    fdNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    receiptNumber: {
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

    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      index: true,
    },

    principalAmount: {
      type: Number,
      required: true,
      min: [1, "Principal amount must be positive"],
    },

    principalPaise: {
      type: Number,
      required: true,
      min: [100, "Minimum FD principal is ₹1.00"],
      validate: {
        validator: Number.isInteger,
        message: "Principal in paise must be an integer",
      },
    },

    interestRate: {
      type: Number,
      required: true,
      min: 0,
      max: 30,
    },

    tenureMonths: {
      type: Number,
      required: true,
      min: 1,
      max: 120,
      validate: {
        validator: Number.isInteger,
        message: "Tenure must be an integer number of months",
      },
    },

    compoundingFrequency: {
      type: String,
      enum: ["quarterly"],
      default: "quarterly",
    },

    expectedInterestPaise: {
      type: Number,
      required: true,
      min: 0,
    },

    maturityAmount: {
      type: Number,
      required: true,
    },

    maturityAmountPaise: {
      type: Number,
      required: true,
      min: 1,
    },

    openedAt: {
      type: Date,
      default: Date.now,
    },

    maturityDate: {
      type: Date,
      required: true,
      index: true,
    },

    autoRenew: {
      type: Boolean,
      default: false,
    },

    maturityReminderSentAt: {
      type: Date,
      default: null,
    },

    status: {
      type: String,
      enum: ["active", "matured", "premature_closed", "renewed"],
      default: "active",
      index: true,
    },

    closedAt: {
      type: Date,
      default: null,
    },

    payoutAmountPaise: {
      type: Number,
      default: null,
    },

    payoutAmount: {
      type: Number,
      default: null,
    },

    penaltyRateApplied: {
      type: Number,
      default: 0,
    },

    closureNotes: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    renewedFrom: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FixedDeposit",
      default: null,
    },

    renewedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "FixedDeposit",
      default: null,
    },

    openingTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    closureTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

fixedDepositSchema.index({ customer: 1, status: 1, createdAt: -1 });

const FixedDeposit = mongoose.model(
  "FixedDeposit",
  fixedDepositSchema,
  "cbs.fixeddeposits"
);

export default FixedDeposit;
