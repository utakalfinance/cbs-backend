import mongoose from "mongoose";

const termDepositProductSchema = new mongoose.Schema(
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

    depositType: {
      type: String,
      enum: ["fd", "rd"],
      required: true,
      index: true,
    },

    tenureMonths: {
      type: Number,
      required: true,
      min: 1,
      max: 120,
      validate: {
        validator: Number.isInteger,
        message: "Tenure must be an integer number of months",
      },
    },

    interestRate: {
      type: Number,
      required: true,
      min: 0,
      max: 30,
    },

    agentCommissionPercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 25,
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
      default: null,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

const TermDepositProduct = mongoose.model(
  "TermDepositProduct",
  termDepositProductSchema,
  "cbs.termdepositproducts"
);

export default TermDepositProduct;
