import mongoose from "mongoose";
import LoanProduct from "../models/LoanProduct.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const DEFAULT_LOAN_PRODUCTS = [
  {
    productCode: "LP-PERS",
    productName: "Personal Loan",
    loanType: "personal",
    interestRate: 14.0,
    minAmountPaise: 1000000, // ₹10,000
    maxAmountPaise: 100000000, // ₹10,00,000
    minTenureMonths: 6,
    maxTenureMonths: 60,
    processingFeePercent: 1.5,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
  {
    productCode: "LP-GRP",
    productName: "Group Loan",
    loanType: "group",
    interestRate: 12.0,
    minAmountPaise: 500000, // ₹5,000
    maxAmountPaise: 50000000, // ₹5,00,000
    minTenureMonths: 3,
    maxTenureMonths: 36,
    processingFeePercent: 1.0,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
  {
    productCode: "LP-BUS",
    productName: "Business Loan",
    loanType: "business",
    interestRate: 13.5,
    minAmountPaise: 2500000, // ₹25,000
    maxAmountPaise: 250000000, // ₹25,00,000
    minTenureMonths: 6,
    maxTenureMonths: 84,
    processingFeePercent: 1.0,
    agentCommissionPercent: 1.0,
    latePenaltyRatePerMonth: 2.0,
  },
];

export const seedLoanProducts = async (req, res) => {
  try {
    let createdCount = 0;
    for (const item of DEFAULT_LOAN_PRODUCTS) {
      const exists = await LoanProduct.findOne({ productCode: item.productCode });
      if (!exists) {
        await LoanProduct.create({ ...item, createdBy: req.user._id });
        createdCount += 1;
      }
    }
    const products = await LoanProduct.find().sort({ productCode: 1 });
    return res.status(200).json({
      success: true,
      message:
        createdCount > 0
          ? `Seeded ${createdCount} default loan product(s)`
          : "Default loan products already exist",
      data: products,
    });
  } catch (error) {
    console.error("Seed loan products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to seed loan products",
    });
  }
};

export const getLoanProducts = async (req, res) => {
  try {
    const existingCount = await LoanProduct.countDocuments();
    if (existingCount === 0 && req.user?._id) {
      for (const item of DEFAULT_LOAN_PRODUCTS) {
        await LoanProduct.create({ ...item, createdBy: req.user._id }).catch(
          () => {}
        );
      }
    }

    const { loanType, status } = req.query;
    const filter = {};
    if (loanType) filter.loanType = loanType;
    if (status) filter.status = status;

    const products = await LoanProduct.find(filter).sort({ productCode: 1 }).lean();
    return res.status(200).json({
      success: true,
      data: products.map((p) => ({
        ...p,
        minAmount: paiseToRupees(p.minAmountPaise),
        maxAmount: paiseToRupees(p.maxAmountPaise),
      })),
    });
  } catch (error) {
    console.error("Get loan products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch loan products",
    });
  }
};

export const createLoanProduct = async (req, res) => {
  try {
    const {
      productCode,
      productName,
      loanType,
      interestRate,
      minAmount,
      maxAmount,
      minTenureMonths,
      maxTenureMonths,
      processingFeePercent = 1.0,
      agentCommissionPercent = 1.0,
      latePenaltyRatePerMonth = 2.0,
      maxLtvPercent,
    } = req.body;

    if (!productCode?.trim() || !productName?.trim() || !loanType) {
      return res.status(400).json({
        success: false,
        message: "Product code, name, and loan type are required",
      });
    }

    let minAmountPaise;
    let maxAmountPaise;
    try {
      minAmountPaise = rupeesToPaise(minAmount);
      maxAmountPaise = rupeesToPaise(maxAmount);
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    if (minAmountPaise > maxAmountPaise) {
      return res.status(400).json({
        success: false,
        message: "Minimum amount cannot exceed maximum amount",
      });
    }

    const minT = Number.parseInt(minTenureMonths, 10);
    const maxT = Number.parseInt(maxTenureMonths, 10);
    if (!Number.isInteger(minT) || !Number.isInteger(maxT) || minT > maxT) {
      return res.status(400).json({
        success: false,
        message: "Valid minimum and maximum tenure months are required",
      });
    }

    const product = await LoanProduct.create({
      productCode: productCode.trim().toUpperCase(),
      productName: productName.trim(),
      loanType,
      interestRate: Number(interestRate),
      minAmountPaise,
      maxAmountPaise,
      minTenureMonths: minT,
      maxTenureMonths: maxT,
      processingFeePercent: Number(processingFeePercent),
      agentCommissionPercent: Number(agentCommissionPercent ?? 1.0),
      latePenaltyRatePerMonth: Number(latePenaltyRatePerMonth),
      maxLtvPercent:
        maxLtvPercent !== undefined && maxLtvPercent !== "" && maxLtvPercent !== null
          ? Number(maxLtvPercent)
          : loanType === "gold"
            ? 75
            : loanType === "vehicle"
              ? 85
              : null,
      createdBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Loan product created successfully",
      data: product,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Loan product code already exists",
      });
    }
    console.error("Create loan product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create loan product",
    });
  }
};

export const updateLoanProduct = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid loan product ID" });
    }

    const product = await LoanProduct.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: "Loan product not found" });
    }

    const numericFields = [
      ["interestRate", 0, 48, "Interest rate"],
      ["processingFeePercent", 0, 10, "Processing fee %"],
      ["agentCommissionPercent", 0, 25, "Agent commission %"],
      ["latePenaltyRatePerMonth", 0, 24, "Late penalty rate"],
    ];

    for (const [key, min, max, label] of numericFields) {
      if (req.body[key] !== undefined) {
        const val = Number(req.body[key]);
        if (!Number.isFinite(val) || val < min || val > max) {
          return res.status(400).json({
            success: false,
            message: `${label} must be between ${min}% and ${max}%`,
          });
        }
        product[key] = val;
      }
    }

    if (req.body.productName !== undefined && String(req.body.productName).trim()) {
      product.productName = String(req.body.productName).trim();
    }

    await product.save();
    return res.status(200).json({
      success: true,
      message: "Loan product updated successfully",
      data: product,
    });
  } catch (error) {
    console.error("Update loan product error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update loan product" });
  }
};

export const updateLoanProductStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!mongoose.Types.ObjectId.isValid(id) || !["active", "inactive"].includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid product ID or status" });
    }
    const product = await LoanProduct.findByIdAndUpdate(
      id,
      { $set: { status } },
      { new: true }
    );
    if (!product) {
      return res.status(404).json({ success: false, message: "Loan product not found" });
    }
    return res.status(200).json({ success: true, data: product });
  } catch (error) {
    console.error("Update loan product error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update loan product" });
  }
};
