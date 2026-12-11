import mongoose from "mongoose";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const withdrawalSchema = new mongoose.Schema(
  {
    withdrawalReference: {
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

    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      index: true,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },

    withdrawalMode: {
      type: String,
      enum: ["cash", "cheque", "transfer"],
      default: "cash",
      required: true,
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

    payeeName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    isThirdParty: {
      type: Boolean,
      default: false,
    },

    collectorPhone: {
      type: String,
      trim: true,
      maxlength: 20,
      default: "",
    },

    collectorIdType: {
      type: String,
      enum: ["", "aadhaar", "pan", "voter_id", "driving_license", "passport"],
      default: "",
    },

    collectorIdNumber: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
    },

    signatureVerified: {
      type: Boolean,
      default: false,
    },

    cashDenominations: {
      type: [
        {
          denomination: { type: Number, required: true, min: 1 },
          count: { type: Number, required: true, min: 0 },
        },
      ],
      default: [],
    },

    panDeclaration: {
      type: String,
      enum: ["not_required", "pan_on_file", "pan_provided", "form_60"],
      default: "not_required",
    },

    panReference: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 20,
      default: "",
    },

    chequeNumber: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
    },

    chequeDate: {
      type: Date,
      default: null,
    },

    chequeBearerType: {
      type: String,
      enum: ["", "self", "bearer", "order"],
      default: "",
    },

    transferRail: {
      type: String,
      enum: ["", "neft", "rtgs", "imps", "dd", "internal"],
      default: "",
    },

    payoutReference: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    beneficiaryBank: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    beneficiaryAccount: {
      type: String,
      trim: true,
      maxlength: 40,
      default: "",
    },

    beneficiaryIfsc: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 20,
      default: "",
    },

    remarks: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "cancelled", "reversed"],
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

withdrawalSchema.pre("validate", function () {
  if (this.amountPaise !== undefined && this.amountPaise !== null) {
    if (Number.isSafeInteger(this.amountPaise)) {
      this.amount = paiseToRupees(this.amountPaise);
    }
  } else if (this.amount !== undefined && this.amount !== null) {
    this.amountPaise = rupeesToPaise(this.amount);
    this.amount = paiseToRupees(this.amountPaise);
  }

  if (this.withdrawalMode === "cheque" && !this.chequeNumber?.trim()) {
    this.invalidate(
      "chequeNumber",
      "Cheque number is required for cheque withdrawals"
    );
  }
});

withdrawalSchema.index({ createdAt: -1 });
withdrawalSchema.index({ status: 1, createdAt: -1 });
withdrawalSchema.index({ withdrawalMode: 1, createdAt: -1 });
withdrawalSchema.index(
  { receiptNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { receiptNumber: { $type: "string" } },
  }
);
withdrawalSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const Withdrawal = mongoose.model(
  "Withdrawal",
  withdrawalSchema,
  "cbs.withdrawals"
);

export default Withdrawal;
