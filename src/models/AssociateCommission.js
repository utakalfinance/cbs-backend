import mongoose from "mongoose";

const associateCommissionSchema = new mongoose.Schema(
  {
    commissionNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    batch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DailyCollectionBatch",
      required: true,
      index: true,
    },

    batchNumber: {
      type: String,
      trim: true,
      default: "",
    },

    associateUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    associateMemberId: {
      type: String,
      trim: true,
      uppercase: true,
      default: "",
      index: true,
    },

    associateName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    entryType: {
      type: String,
      enum: ["savings_deposit", "rd_installment", "loan_emi"],
      required: true,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },

    sourceRef: {
      type: String,
      trim: true,
      default: "",
    },

    collectedAmountPaise: {
      type: Number,
      required: true,
      min: 1,
    },

    commissionPercent: {
      type: Number,
      required: true,
      min: 0,
      max: 25,
    },

    commissionPaise: {
      type: Number,
      required: true,
      min: 0,
    },

    accrualJournalEntry: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalEntry",
      default: null,
    },

    status: {
      type: String,
      enum: ["accrued", "paid", "cancelled"],
      default: "accrued",
      index: true,
    },

    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    paidAt: {
      type: Date,
      default: null,
    },

    payoutMode: {
      type: String,
      enum: ["", "cash", "account_credit"],
      default: "",
    },

    payoutReference: {
      type: String,
      trim: true,
      default: "",
    },

    payoutJournalEntry: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalEntry",
      default: null,
    },
  },
  { timestamps: true }
);

const AssociateCommission = mongoose.model(
  "AssociateCommission",
  associateCommissionSchema,
  "cbs.associatecommissions"
);

export default AssociateCommission;
