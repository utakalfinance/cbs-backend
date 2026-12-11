import mongoose from "mongoose";

const savingsProductSchema = new mongoose.Schema(
  {
    productCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 20,
    },

    productName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    accountType: {
      type: String,
      enum: ["savings", "current"],
      default: "savings",
      index: true,
    },

    schemeCategory: {
      type: String,
      enum: ["regular", "zero_balance", "minor", "senior_citizen", "premium", "current"],
      required: true,
      index: true,
    },

    description: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    minimumBalancePaise: {
      type: Number,
      required: true,
      min: [0, "Minimum balance cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Minimum balance in paise must be an integer",
      },
    },

    interestRate: {
      type: Number,
      required: true,
      min: [0, "Interest rate cannot be negative"],
      max: [20, "Interest rate cannot exceed 20%"],
    },

    agentCommissionPercent: {
      type: Number,
      default: 0,
      min: [0, "Agent commission cannot be negative"],
      max: [25, "Agent commission cannot exceed 25%"],
    },

    dailyWithdrawalLimitPaise: {
      type: Number,
      required: true,
      min: [0, "Daily withdrawal limit cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Daily withdrawal limit in paise must be an integer",
      },
    },

    dailyTransferLimitPaise: {
      type: Number,
      required: true,
      min: [0, "Daily transfer limit cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Daily transfer limit in paise must be an integer",
      },
    },

    portalEligible: {
      type: Boolean,
      default: true,
    },

    allowJoint: {
      type: Boolean,
      default: true,
    },

    allowMinor: {
      type: Boolean,
      default: false,
    },

    minCustomerAge: {
      type: Number,
      default: 0,
      min: 0,
      max: 120,
    },

    maxCustomerAge: {
      type: Number,
      default: null,
      min: 1,
      max: 120,
    },

    isDefault: {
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
  { timestamps: true }
);

const SavingsProduct = mongoose.model(
  "SavingsProduct",
  savingsProductSchema,
  "cbs.savingsproducts"
);

export default SavingsProduct;
