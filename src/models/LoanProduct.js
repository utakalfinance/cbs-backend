import mongoose from "mongoose";

const loanProductSchema = new mongoose.Schema(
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

    loanType: {
      type: String,
      enum: ["personal", "group", "business", "gold", "vehicle", "other"],
      required: true,
      index: true,
    },

    interestRate: {
      type: Number,
      required: true,
      min: 0,
      max: 48,
    },

    minAmountPaise: {
      type: Number,
      required: true,
      min: 100,
    },

    maxAmountPaise: {
      type: Number,
      required: true,
      min: 100,
    },

    minTenureMonths: {
      type: Number,
      required: true,
      min: 1,
      max: 360,
    },

    maxTenureMonths: {
      type: Number,
      required: true,
      min: 1,
      max: 360,
    },

    processingFeePercent: {
      type: Number,
      default: 1.0,
      min: 0,
      max: 10,
    },

    agentCommissionPercent: {
      type: Number,
      default: 1.0,
      min: 0,
      max: 25,
    },

    latePenaltyRatePerMonth: {
      type: Number,
      default: 2.0,
      min: 0,
      max: 24,
    },

    maxLtvPercent: {
      type: Number,
      default: null,
      min: 0,
      max: 100,
    },

    foreclosureChargePercent: {
      type: Number,
      default: 2.0,
      min: 0,
      max: 10,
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
  },
  { timestamps: true }
);

const LoanProduct = mongoose.model(
  "LoanProduct",
  loanProductSchema,
  "cbs.loanproducts"
);

export default LoanProduct;
