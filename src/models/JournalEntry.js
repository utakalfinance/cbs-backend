import mongoose from "mongoose";

const journalLineSchema = new mongoose.Schema(
  {
    glAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GLAccount",
      required: true,
    },

    entryType: {
      type: String,
      enum: ["debit", "credit"],
      required: true,
    },

    amountPaise: {
      type: Number,
      required: true,
      min: [1, "Line amount in paise must be at least 1"],
      validate: {
        validator: Number.isInteger,
        message: "Line amount in paise must be an integer",
      },
    },

    description: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
  },
  { _id: false }
);

const journalEntrySchema = new mongoose.Schema(
  {
    journalNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },

    entryDate: {
      type: Date,
      default: Date.now,
      index: true,
    },

    sourceModule: {
      type: String,
      enum: [
        "manual",
        "deposit",
        "withdrawal",
        "transfer",
        "transaction",
        "clearing",
        "settlement",
        "reversal",
        "system",
      ],
      default: "manual",
      index: true,
    },

    referenceId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },

    referenceNumber: {
      type: String,
      trim: true,
      default: "",
    },

    narration: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },

    lines: {
      type: [journalLineSchema],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length >= 2,
        message: "A journal entry must contain at least two lines",
      },
    },

    totalDebitPaise: {
      type: Number,
      required: true,
      min: [1, "Total debits must be positive"],
      validate: {
        validator: Number.isInteger,
        message: "Total debits must be an integer",
      },
    },

    totalCreditPaise: {
      type: Number,
      required: true,
      min: [1, "Total credits must be positive"],
      validate: {
        validator: Number.isInteger,
        message: "Total credits must be an integer",
      },
    },

    status: {
      type: String,
      enum: ["posted", "reversed"],
      default: "posted",
      index: true,
    },

    postedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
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

    reversalJournal: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalEntry",
      default: null,
    },

    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
      default: undefined,
    },
  },
  {
    timestamps: true,
  }
);

journalEntrySchema.pre("validate", function () {
  if (!Array.isArray(this.lines) || this.lines.length < 2) {
    this.invalidate("lines", "A journal entry must contain at least two lines");
    return;
  }

  let debits = 0;
  let credits = 0;

  for (const line of this.lines) {
    if (!Number.isSafeInteger(line.amountPaise) || line.amountPaise < 1) {
      this.invalidate("lines", "Every line amount must be a positive integer");
      return;
    }

    if (line.entryType === "debit") {
      debits += line.amountPaise;
    } else if (line.entryType === "credit") {
      credits += line.amountPaise;
    }
  }

  this.totalDebitPaise = debits;
  this.totalCreditPaise = credits;

  if (debits <= 0 || debits !== credits) {
    this.invalidate(
      "lines",
      "Journal entry is unbalanced: Total Debits must equal Total Credits"
    );
  }
});

journalEntrySchema.index({ "lines.glAccount": 1, entryDate: -1 });
journalEntrySchema.index({ entryDate: -1, createdAt: -1 });
journalEntrySchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

const JournalEntry = mongoose.model(
  "JournalEntry",
  journalEntrySchema,
  "cbs.journalentries"
);

export default JournalEntry;
