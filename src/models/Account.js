
import mongoose from "mongoose";
import { randomInt } from "crypto";

const PRODUCT_DIGITS = {
  savings: "10",
  current: "15",
  fixed_deposit: "20",
  recurring_deposit: "30",
};

const computeLuhnCheckDigit = (numericStr) => {
  let sum = 0;
  let doubleNext = true;
  for (let i = numericStr.length - 1; i >= 0; i -= 1) {
    let digit = Number(numericStr[i]);
    if (doubleNext) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleNext = !doubleNext;
  }
  return String((10 - (sum % 10)) % 10);
};

const resolveBranchDigits = (branchCode = "") => {
  const digitsOnly = String(branchCode).replace(/\D/g, "");
  if (digitsOnly.length >= 3) {
    return digitsOnly.slice(-3);
  }
  if (digitsOnly.length > 0) {
    return digitsOnly.padStart(3, "0");
  }
  if (!branchCode) return "000";
  let hash = 0;
  for (let i = 0; i < branchCode.length; i += 1) {
    hash = (hash * 31 + branchCode.charCodeAt(i)) % 1000;
  }
  return String(hash).padStart(3, "0");
};

export const buildStructuredAccountNumber = ({
  branchCode = "",
  accountType = "savings",
} = {}) => {
  const productPart = PRODUCT_DIGITS[accountType] || "10";
  const branchPart = resolveBranchDigits(branchCode);
  const randomPart = String(randomInt(1000000, 9999999));
  const payload = `${productPart}${branchPart}${randomPart}`;
  const checkDigit = computeLuhnCheckDigit(payload);
  return `KNB${payload}${checkDigit}`;
};

export const isValidStructuredAccountNumber = (accountNumber = "") => {
  const clean = String(accountNumber).trim().toUpperCase();
  if (!/^KNB\d{13}$/.test(clean)) return false;
  const digits = clean.slice(3);
  const body = digits.slice(0, -1);
  const checkDigit = digits.slice(-1);
  return computeLuhnCheckDigit(body) === checkDigit;
};

const generateAccountNumber = () => buildStructuredAccountNumber({});

const authorizedSignatorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    designation: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "",
    },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    idNumberMasked: {
      type: String,
      trim: true,
      maxlength: 30,
      default: "",
    },
  },
  { _id: false }
);

const jointHolderSchema = new mongoose.Schema(
  {
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    relationship: {
      type: String,
      trim: true,
      maxlength: 60,
      default: "",
    },
    addedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const accountStatusHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "active", "inactive", "dormant", "rejected", "frozen", "closed"],
      required: true,
    },
    previousStatus: {
      type: String,
      default: "",
    },
    freezeType: {
      type: String,
      enum: ["", "debit_freeze", "credit_freeze", "total_freeze"],
      default: "",
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    changedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const accountSchema = new mongoose.Schema(
  {
    accountNumber: {
      type: String,
      unique: true,
      required: true,
      default: generateAccountNumber,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },

    branch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    accountType: {
      type: String,
      enum: [
        "savings",
        "current",
        "fixed_deposit",
        "recurring_deposit",
      ],
      required: true,
    },

    savingsProduct: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SavingsProduct",
      default: null,
      index: true,
    },

    accountMode: {
      type: String,
      enum: ["single", "joint", "minor", "corporate"],
      default: "single",
      required: true,
    },

    modeOfOperation: {
      type: String,
      enum: [
        "",
        "single",
        "either_or_survivor",
        "former_or_survivor",
        "jointly",
        "anyone_or_survivor",
        "minor_with_guardian",
        "sole_proprietor",
        "any_two_jointly",
        "authorized_signatory",
      ],
      default: "single",
    },

    jointHolders: {
      type: [jointHolderSchema],
      default: [],
    },

    authorizedSignatories: {
      type: [authorizedSignatorySchema],
      default: [],
    },

    services: {
      chequeBook: { type: Boolean, default: false },
      passbook: { type: Boolean, default: true },
      eStatement: { type: Boolean, default: true },
      smsAlerts: { type: Boolean, default: true },
      emailAlerts: { type: Boolean, default: true },
      portalAccess: { type: Boolean, default: true },
    },

    accountPurpose: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },

    expectedMonthlyTurnover: {
      type: String,
      enum: ["", "below_1l", "1l_to_5l", "5l_to_25l", "above_25l"],
      default: "",
    },

    eddRemarks: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },

    eddVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    eddVerifiedAt: {
      type: Date,
      default: null,
    },

    initialDeposit: {
      deposit: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Deposit",
        default: null,
      },
      depositReference: {
        type: String,
        trim: true,
        default: "",
      },
      amountPaise: {
        type: Number,
        default: 0,
      },
      paymentMode: {
        type: String,
        enum: ["", "cash", "cheque", "transfer"],
        default: "",
      },
    },

    nomineeOptOut: {
      type: Boolean,
      default: false,
    },

    nominee: {
      name: {
        type: String,
        trim: true,
        maxlength: 100,
        default: "",
      },
      relationship: {
        type: String,
        enum: [
          "",
          "spouse",
          "son",
          "daughter",
          "father",
          "mother",
          "brother",
          "sister",
          "other",
        ],
        default: "",
      },
      dateOfBirth: {
        type: Date,
        default: null,
      },
      mobile: {
        type: String,
        trim: true,
        set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
        match: [
          /^[6-9]\d{9}$/,
          "Please provide a valid 10-digit nominee mobile number",
        ],
      },
      address: {
        type: String,
        trim: true,
        maxlength: 250,
        default: "",
      },
      guardianName: {
        type: String,
        trim: true,
        maxlength: 100,
        default: "",
      },
      guardianRelationship: {
        type: String,
        trim: true,
        maxlength: 60,
        default: "",
      },
    },

    nomineeUpdatedAt: {
      type: Date,
      default: null,
    },

    nomineeUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    status: {
      type: String,
      enum: ["pending", "active", "inactive", "dormant", "rejected", "frozen", "closed"],
      default: "pending",
    },

    freezeType: {
      type: String,
      enum: ["", "debit_freeze", "credit_freeze", "total_freeze"],
      default: "",
    },

    statusReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    lienAmountPaise: {
      type: Number,
      default: 0,
      min: [0, "Lien amount cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Lien amount in paise must be an integer",
      },
    },

    lienReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    lienUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    lienUpdatedAt: {
      type: Date,
      default: null,
    },

    lastCustomerTransactionAt: {
      type: Date,
      default: null,
    },

    dormantMarkedAt: {
      type: Date,
      default: null,
    },

    currency: {
      type: String,
      default: "INR",
      immutable: true,
    },

    openedAt: {
      type: Date,
      default: Date.now,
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
      maxlength: 300,
      default: "",
    },

    frozenBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    frozenAt: {
      type: Date,
      default: null,
    },

    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    closedAt: {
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

    balanceLockVersion: {
      type: Number,
      default: 0,
    },

    statusHistory: {
      type: [accountStatusHistorySchema],
      default: [],
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
  }
);

accountSchema.index({ customer: 1, status: 1 });
accountSchema.index({ branch: 1, status: 1 });
accountSchema.index({ accountType: 1, status: 1 });
accountSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true }
);
accountSchema.index(
  { customer: 1, accountType: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "pending" },
  }
);

const Account = mongoose.model("Account", accountSchema, "cbs.accounts");

export default Account;
