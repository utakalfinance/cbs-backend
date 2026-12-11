import mongoose from "mongoose";

const loanRepaymentSchema = new mongoose.Schema(
  {
    receiptNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    loan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Loan",
      required: true,
      index: true,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },

    installmentNumber: {
      type: Number,
      required: true,
      min: 0,
    },

    repaymentType: {
      type: String,
      enum: ["emi", "part_prepayment", "foreclosure"],
      default: "emi",
    },

    paymentMode: {
      type: String,
      enum: ["cash", "account_debit", "transfer", "auto_debit"],
      default: "cash",
    },

    amount: { type: Number, required: true },
    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: "Must be integer paise" },
    },

    penaltyPaidPaise: { type: Number, default: 0, min: 0 },
    interestPaidPaise: { type: Number, default: 0, min: 0 },
    principalPaidPaise: { type: Number, default: 0, min: 0 },
    feePaidPaise: { type: Number, default: 0, min: 0 },

    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    journalEntry: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalEntry",
      default: null,
    },

    collectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
      default: undefined,
    },
  },
  { timestamps: true }
);

loanRepaymentSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const LoanRepayment = mongoose.model(
  "LoanRepayment",
  loanRepaymentSchema,
  "cbs.loanrepayments"
);

export default LoanRepayment;
