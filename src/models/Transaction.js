
import mongoose from "mongoose";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const transactionSchema = new mongoose.Schema(
  {
    referenceNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    transactionType: {
      type: String,
      enum: ["deposit", "withdrawal", "transfer"],
      required: true,
    },

    category: {
      type: String,
      enum: [
        "deposit",
        "withdrawal",
        "transfer",
        "loan_disbursement",
        "loan_repayment",
        "fd_opening",
        "fd_maturity",
        "rd_opening",
        "rd_installment",
        "rd_maturity",
        "interest_credit",
        "fee_charge",
        "account_closure",
        "reversal",
        "other",
      ],
      default: "other",
      index: true,
    },

    counterpartyLabel: {
      type: String,
      trim: true,
      maxlength: 180,
      default: "",
    },

    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    channel: {
      type: String,
      enum: [
        "cash",
        "cheque",
        "internal",
        "transfer",
        "neft",
        "rtgs",
        "imps",
        "upi",
        "system",
      ],
      default: "system",
      index: true,
    },

    settlementGlCode: {
      type: String,
      trim: true,
      default: "",
    },

    utrNumber: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    valueDate: {
      type: Date,
      default: null,
    },

    fromAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    toAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    amount: {
      type: Number,
      required: true,
      min: [0.01, "Amount must be greater than zero"],
    },

    amountPaise: {
      type: Number,
      required: true,
      min: [1, "Amount in paise must be at least 1"],
      validate: {
        validator: Number.isInteger,
        message: "Amount in paise must be an integer",
      },
    },

    currency: {
      type: String,
      default: "INR",
      immutable: true,
    },

    description: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "reversed"],
      default: "pending",
      index: true,
    },

    initiatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    rejectedAt: {
      type: Date,
      default: null,
    },

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
      default: undefined,
    },

    ledgerPosted: {
      type: Boolean,
      default: false,
      index: true,
    },

    ledgerPostedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

transactionSchema.pre("validate", function () {
  if (!this.category || this.category === "other") {
    const desc = (this.description || "").toLowerCase();
    if (desc.includes("reversal") || desc.includes("refund") || desc.includes("bounced")) {
      this.category = "reversal";
    } else if (desc.includes("fee") || desc.includes("charge")) {
      this.category = "fee_charge";
    } else if (desc.includes("loan disbursement")) {
      this.category = "loan_disbursement";
    } else if (desc.includes("loan emi") || desc.includes("repayment")) {
      this.category = "loan_repayment";
    } else if (desc.includes("fixed deposit opening") || desc.includes("fd opening")) {
      this.category = "fd_opening";
    } else if (desc.includes("fixed deposit") || desc.includes("fd maturity") || desc.includes("fd renewal")) {
      this.category = "fd_maturity";
    } else if (desc.includes("recurring deposit opening") || desc.includes("rd opening")) {
      this.category = "rd_opening";
    } else if (desc.includes("rd installment")) {
      this.category = "rd_installment";
    } else if (desc.includes("rd maturity") || desc.includes("recurring deposit")) {
      this.category = "rd_maturity";
    } else if (desc.includes("interest credit")) {
      this.category = "interest_credit";
    } else if (desc.includes("closure settlement")) {
      this.category = "account_closure";
    } else if (["deposit", "withdrawal", "transfer"].includes(this.transactionType)) {
      this.category = this.transactionType;
    }
  }

  if (this.amountPaise !== undefined && this.amountPaise !== null) {
    if (Number.isSafeInteger(this.amountPaise)) {
      this.amount = paiseToRupees(this.amountPaise);
    }
    return;
  }

  if (this.amount !== undefined && this.amount !== null) {
    this.amountPaise = rupeesToPaise(this.amount);
    this.amount = paiseToRupees(this.amountPaise);
  }
});

transactionSchema.index({ createdAt: -1 });
transactionSchema.index({ status: 1, createdAt: -1 });
transactionSchema.index({ transactionType: 1, createdAt: -1 });
transactionSchema.index({ category: 1, createdAt: -1 });
transactionSchema.index({ channel: 1, createdAt: -1 });
transactionSchema.index({ utrNumber: 1 });
transactionSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const Transaction = mongoose.model(
  "Transaction",
  transactionSchema,
  "cbs.transactions"
);

export default Transaction;
