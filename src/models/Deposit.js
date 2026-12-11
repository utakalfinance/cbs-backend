import mongoose from "mongoose";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const depositSchema = new mongoose.Schema(
  {
    depositReference: {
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

    depositType: {
      type: String,
      enum: ["cash_deposit", "cheque_deposit", "transfer_deposit"],
      required: true,
    },

    paymentMode: {
      type: String,
      enum: ["cash", "cheque", "transfer"],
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

    depositorName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    isThirdParty: {
      type: Boolean,
      default: false,
    },

    depositorPhone: {
      type: String,
      trim: true,
      maxlength: 20,
      default: "",
    },

    depositorIdType: {
      type: String,
      enum: ["", "aadhaar", "pan", "voter_id", "driving_license", "passport"],
      default: "",
    },

    depositorIdNumber: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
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

    bankName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    chequeIfsc: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 20,
      default: "",
    },

    drawerName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    transferRail: {
      type: String,
      enum: ["", "neft", "rtgs", "imps", "upi", "dd", "internal"],
      default: "",
    },

    utrReference: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    remitterName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    remitterBank: {
      type: String,
      trim: true,
      maxlength: 120,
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
      enum: ["pending", "verified", "approved", "rejected", "reversed", "bounced"],
      default: "pending",
      index: true,
    },

    clearingStatus: {
      type: String,
      enum: ["not_applicable", "pending_clearing", "cleared", "bounced"],
      default: "not_applicable",
      index: true,
    },

    clearingReference: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },

    clearedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    clearedAt: {
      type: Date,
      default: null,
    },

    bouncedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    bouncedAt: {
      type: Date,
      default: null,
    },

    bounceReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    bounceChargePaise: {
      type: Number,
      default: 0,
      min: [0, "Bounce charge cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Bounce charge in paise must be an integer",
      },
    },

    initiatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    verifiedAt: {
      type: Date,
      default: null,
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

depositSchema.pre("validate", function () {
  if (this.amountPaise !== undefined && this.amountPaise !== null) {
    if (Number.isSafeInteger(this.amountPaise)) {
      this.amount = paiseToRupees(this.amountPaise);
    }
  } else if (this.amount !== undefined && this.amount !== null) {
    this.amountPaise = rupeesToPaise(this.amount);
    this.amount = paiseToRupees(this.amountPaise);
  }

  if (this.paymentMode === "cheque") {
    if (!this.chequeNumber?.trim()) {
      this.invalidate("chequeNumber", "Cheque number is required for cheque deposits");
    }
    if (!this.bankName?.trim()) {
      this.invalidate("bankName", "Bank name is required for cheque deposits");
    }
  }
});

depositSchema.index({ createdAt: -1 });
depositSchema.index({ status: 1, createdAt: -1 });
depositSchema.index({ paymentMode: 1, createdAt: -1 });
depositSchema.index(
  { receiptNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { receiptNumber: { $type: "string" } },
  }
);
depositSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const Deposit = mongoose.model("Deposit", depositSchema, "cbs.deposits");

export default Deposit;
