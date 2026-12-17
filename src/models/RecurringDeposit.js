import mongoose from "mongoose";

const installmentSchema = new mongoose.Schema(
  {
    installmentNumber: {
      type: Number,
      required: true,
      min: 1,
    },

    dueDate: {
      type: Date,
      required: true,
    },

    amountPaise: {
      type: Number,
      required: true,
      min: 1,
    },

    status: {
      type: String,
      enum: ["pending", "paid", "missed"],
      default: "pending",
    },

    paidAt: {
      type: Date,
      default: null,
    },

    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    receiptNumber: {
      type: String,
      default: "",
    },

    reminderSentAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const recurringDepositSchema = new mongoose.Schema(
  {
    rdNumber: {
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

    monthlyInstallment: {
      type: Number,
      required: true,
    },

    monthlyInstallmentPaise: {
      type: Number,
      required: true,
      min: [100, "Minimum RD installment is ₹1.00"],
      validate: {
        validator: Number.isInteger,
        message: "Monthly installment in paise must be an integer",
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

    installments: {
      type: [installmentSchema],
      default: [],
    },

    status: {
      type: String,
      enum: ["active", "matured", "premature_closed"],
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

    closureNotes: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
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

recurringDepositSchema.index({ customer: 1, status: 1, createdAt: -1 });

const RecurringDeposit = mongoose.model(
  "RecurringDeposit",
  recurringDepositSchema,
  "cbs.recurringdeposits"
);

export default RecurringDeposit;
