import mongoose from "mongoose";

const ledgerEntrySchema = new mongoose.Schema(
  {
    transaction: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      required: true,
      immutable: true,
      index: true,
    },

    account: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      required: true,
      immutable: true,
      index: true,
    },

    entryType: {
      type: String,
      enum: ["debit", "credit"],
      required: true,
      immutable: true,
    },

    amountPaise: {
      type: Number,
      required: true,
      immutable: true,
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

    postedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },

    postedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate ledger entries for the same transaction, account, and entry type
ledgerEntrySchema.index(
  { transaction: 1, account: 1, entryType: 1 },
  { unique: true }
);

// Fast account statement and balance aggregation queries
ledgerEntrySchema.index({ account: 1, postedAt: -1 });

const LedgerEntry = mongoose.model(
  "LedgerEntry",
  ledgerEntrySchema,
  "cbs.ledgerentries"
);

export default LedgerEntry;
