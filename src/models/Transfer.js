import mongoose from "mongoose";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const transferSchema = new mongoose.Schema(
  {
    transferReference: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    receiptNumber: {
      type: String,
      default: undefined,
      trim: true,
    },

    transferScope: {
      type: String,
      enum: ["same_branch", "inter_branch", "external_simulated"],
      default: "same_branch",
      required: true,
    },

    paymentRail: {
      type: String,
      enum: ["internal", "neft", "rtgs", "imps", "upi"],
      default: "internal",
      required: true,
    },

    simulationNote: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    fromAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      index: true,
    },

    toAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
      index: true,
    },

    beneficiary: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Beneficiary",
      default: null,
    },

    externalRecipient: {
      name: { type: String, trim: true, default: "" },
      accountNumber: { type: String, trim: true, default: "" },
      ifscCode: { type: String, uppercase: true, trim: true, default: "" },
      bankName: { type: String, trim: true, default: "" },
      upiId: { type: String, lowercase: true, trim: true, default: "" },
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

    remarks: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    status: {
      type: String,
      enum: [
        "pending",
        "approved",
        "rejected",
        "cancelled",
        "failed",
        "reversed",
      ],
      default: "pending",
      index: true,
    },

    settlementStatus: {
      type: String,
      enum: ["not_applicable", "queued", "settled", "returned"],
      default: "not_applicable",
      index: true,
    },

    utrNumber: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    settledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    settledAt: {
      type: Date,
      default: null,
    },

    returnedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    returnedAt: {
      type: Date,
      default: null,
    },

    returnReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    failureReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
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

    approvedAt: {
      type: Date,
      default: null,
    },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    rejectedAt: {
      type: Date,
      default: null,
    },

    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    reversedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    reversedAt: {
      type: Date,
      default: null,
    },

    reversalReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    reversalStatus: {
      type: String,
      enum: ["none", "pending", "approved", "rejected"],
      default: "none",
      index: true,
    },

    reversalRequestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    reversalRequestedAt: {
      type: Date,
      default: null,
    },

    reversalRejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    reversalTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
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

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
      default: undefined,
    },

    idempotencyHash: {
      type: String,
      trim: true,
      maxlength: 128,
      default: "",
    },
  },
  {
    timestamps: true,
  }
);

transferSchema.pre("validate", function () {
  if (this.amountPaise !== undefined && this.amountPaise !== null) {
    if (Number.isSafeInteger(this.amountPaise)) {
      this.amount = paiseToRupees(this.amountPaise);
    }
  } else if (this.amount !== undefined && this.amount !== null) {
    this.amountPaise = rupeesToPaise(this.amount);
    this.amount = paiseToRupees(this.amountPaise);
  }

  if (this.paymentRail === "internal") {
    if (!this.toAccount) {
      this.invalidate(
        "toAccount",
        "Destination account is required for internal transfers"
      );
    } else if (
      this.fromAccount &&
      this.fromAccount.toString() === this.toAccount.toString()
    ) {
      this.invalidate(
        "toAccount",
        "Source and destination accounts cannot be the same"
      );
    }
  }
});

transferSchema.index({ createdAt: -1 });
transferSchema.index({ status: 1, createdAt: -1 });
transferSchema.index({ paymentRail: 1, createdAt: -1 });
transferSchema.index(
  { receiptNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { receiptNumber: { $type: "string" } },
  }
);
transferSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const Transfer = mongoose.model("Transfer", transferSchema, "cbs.transfers");

export default Transfer;
