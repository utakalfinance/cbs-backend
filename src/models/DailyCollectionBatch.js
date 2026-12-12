import mongoose from "mongoose";

const collectionEntrySchema = new mongoose.Schema(
  {
    lineNumber: {
      type: Number,
      required: true,
      min: 1,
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

    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },

    recurringDeposit: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "RecurringDeposit",
      default: null,
    },

    rdInstallmentNumber: {
      type: Number,
      default: null,
      min: 1,
    },

    loan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Loan",
      default: null,
    },

    loanInstallmentNumber: {
      type: Number,
      default: null,
      min: 1,
    },

    targetRef: {
      type: String,
      trim: true,
      maxlength: 60,
      default: "",
    },

    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },

    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Amount in paise must be an integer",
      },
    },

    receiptRef: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "",
    },

    remarks: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    commissionPercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 25,
    },

    commissionPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    status: {
      type: String,
      enum: ["pending", "posted", "rejected"],
      default: "pending",
    },

    postedTransaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },

    postedRepayment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LoanRepayment",
      default: null,
    },

    postedReceiptNumber: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { _id: true }
);

const dailyCollectionBatchSchema = new mongoose.Schema(
  {
    batchNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    collectionDate: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },

    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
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

    associateMobile: {
      type: String,
      trim: true,
      maxlength: 20,
      default: "",
    },

    entrySource: {
      type: String,
      enum: ["associate_self", "staff_behalf"],
      required: true,
    },

    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    entries: {
      type: [collectionEntrySchema],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0 && arr.length <= 100,
        message: "Batch must contain between 1 and 100 collection entries",
      },
    },

    totalEntriesCount: {
      type: Number,
      required: true,
      min: 1,
    },

    totalAmount: {
      type: Number,
      required: true,
      min: 0.01,
    },

    totalAmountPaise: {
      type: Number,
      required: true,
      min: 1,
    },

    totalCommissionPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    cashHandedOverPaise: {
      type: Number,
      default: 0,
      min: 0,
    },

    notes: {
      type: String,
      trim: true,
      maxlength: 400,
      default: "",
    },

    status: {
      type: String,
      enum: ["pending_approval", "approved", "rejected", "cancelled"],
      default: "pending_approval",
      index: true,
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

    approvalRemarks: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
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
      maxlength: 300,
      default: "",
    },
  },
  { timestamps: true }
);

const DailyCollectionBatch = mongoose.model(
  "DailyCollectionBatch",
  dailyCollectionBatchSchema,
  "cbs.dailycollectionbatches"
);

export default DailyCollectionBatch;
