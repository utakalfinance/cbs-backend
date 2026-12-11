import mongoose from "mongoose";

const DEBIT_NORMAL_CATEGORIES = new Set(["assets", "expenses"]);

const glAccountSchema = new mongoose.Schema(
  {
    accountCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 20,
    },

    accountName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    category: {
      type: String,
      enum: ["assets", "liabilities", "income", "expenses", "equity"],
      required: true,
      index: true,
    },

    normalBalance: {
      type: String,
      enum: ["debit", "credit"],
      required: true,
    },

    description: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    isSystem: {
      type: Boolean,
      default: false,
    },

    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
      index: true,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

glAccountSchema.pre("validate", function () {
  if (!this.normalBalance && this.category) {
    this.normalBalance = DEBIT_NORMAL_CATEGORIES.has(this.category)
      ? "debit"
      : "credit";
  }
});

glAccountSchema.index({ category: 1, accountCode: 1 });

const GLAccount = mongoose.model("GLAccount", glAccountSchema, "cbs.glaccounts");

export default GLAccount;
