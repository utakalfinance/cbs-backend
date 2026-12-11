import mongoose from "mongoose";
import SavingsProduct from "../models/SavingsProduct.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const SCHEME_CATEGORIES = [
  "regular",
  "zero_balance",
  "minor",
  "senior_citizen",
  "premium",
  "current",
];

const PRODUCT_ACCOUNT_TYPES = ["savings", "current"];

export const DEFAULT_SAVINGS_PRODUCTS = [
  {
    productCode: "SB-REG",
    productName: "Regular Savings Account",
    accountType: "savings",
    schemeCategory: "regular",
    description: "Standard individual or joint savings account with full digital portal access.",
    minimumBalancePaise: 100000, // ₹1,000
    interestRate: 4.0,
    dailyWithdrawalLimitPaise: 20000000, // ₹2,00,000
    dailyTransferLimitPaise: 50000000, // ₹5,00,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 18,
    maxCustomerAge: null,
    isDefault: true,
  },
  {
    productCode: "SB-BSBDA",
    productName: "Basic Savings (Zero-Balance / BSBDA)",
    accountType: "savings",
    schemeCategory: "zero_balance",
    description: "Financial inclusion zero-balance savings scheme with capped daily limits.",
    minimumBalancePaise: 0, // ₹0
    interestRate: 3.5,
    dailyWithdrawalLimitPaise: 2500000, // ₹25,000
    dailyTransferLimitPaise: 5000000, // ₹50,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 18,
    maxCustomerAge: null,
    isDefault: false,
  },
  {
    productCode: "SB-MINOR",
    productName: "Minor / Student Savings",
    accountType: "savings",
    schemeCategory: "minor",
    description: "Guardian-operated zero-balance account for customers under 18 years; portal transfers disabled.",
    minimumBalancePaise: 0, // ₹0
    interestRate: 4.0,
    dailyWithdrawalLimitPaise: 1000000, // ₹10,000
    dailyTransferLimitPaise: 0, // ₹0
    portalEligible: false,
    allowJoint: false,
    allowMinor: true,
    minCustomerAge: 0,
    maxCustomerAge: 17,
    isDefault: false,
  },
  {
    productCode: "SB-SR",
    productName: "Senior Citizen Savings",
    accountType: "savings",
    schemeCategory: "senior_citizen",
    description: "Preferential interest rate and relaxed minimum balance for citizens aged 60+.",
    minimumBalancePaise: 50000, // ₹500
    interestRate: 5.0,
    dailyWithdrawalLimitPaise: 20000000, // ₹2,00,000
    dailyTransferLimitPaise: 50000000, // ₹5,00,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 60,
    maxCustomerAge: null,
    isDefault: false,
  },
  {
    productCode: "SB-PREM",
    productName: "Privilege Savings Account",
    accountType: "savings",
    schemeCategory: "premium",
    description: "High-balance tier with higher interest rate and elevated daily transaction limits.",
    minimumBalancePaise: 2500000, // ₹25,000
    interestRate: 4.75,
    dailyWithdrawalLimitPaise: 50000000, // ₹5,00,000
    dailyTransferLimitPaise: 100000000, // ₹10,00,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 18,
    maxCustomerAge: null,
    isDefault: false,
  },
  {
    productCode: "CA-BASIC",
    productName: "Current Account — Standard Business",
    accountType: "current",
    schemeCategory: "current",
    description: "Business & proprietorship current account with zero interest and elevated transaction limits.",
    minimumBalancePaise: 500000, // ₹5,000
    interestRate: 0,
    dailyWithdrawalLimitPaise: 50000000, // ₹5,00,000
    dailyTransferLimitPaise: 250000000, // ₹25,00,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 18,
    maxCustomerAge: null,
    isDefault: false,
  },
  {
    productCode: "CA-CORP",
    productName: "Current Account — Corporate Privilege",
    accountType: "current",
    schemeCategory: "current",
    description: "High-volume corporate current account with multi-signatory mandate support.",
    minimumBalancePaise: 2500000, // ₹25,000
    interestRate: 0,
    dailyWithdrawalLimitPaise: 100000000, // ₹10,00,000
    dailyTransferLimitPaise: 1000000000, // ₹1,00,00,000
    portalEligible: true,
    allowJoint: true,
    allowMinor: false,
    minCustomerAge: 18,
    maxCustomerAge: null,
    isDefault: false,
  },
];

export const formatSavingsProduct = (doc) => {
  if (!doc) return doc;
  const obj = doc.toObject ? doc.toObject() : doc;
  return {
    ...obj,
    minimumBalance: paiseToRupees(obj.minimumBalancePaise || 0),
    dailyWithdrawalLimit: paiseToRupees(obj.dailyWithdrawalLimitPaise || 0),
    dailyTransferLimit: paiseToRupees(obj.dailyTransferLimitPaise || 0),
  };
};

export const ensureDefaultSavingsProducts = async (userId) => {
  if (!userId) return 0;

  const existingCodes = new Set(
    (await SavingsProduct.find({}, "productCode").lean()).map((p) => p.productCode)
  );
  let created = 0;
  for (const item of DEFAULT_SAVINGS_PRODUCTS) {
    if (!existingCodes.has(item.productCode)) {
      await SavingsProduct.create({ ...item, createdBy: userId });
      created += 1;
    }
  }
  return created;
};

const parseNonNegativePaise = (rupeesVal, paiseVal, label) => {
  if (paiseVal !== undefined && paiseVal !== null && paiseVal !== "") {
    const num = Number(paiseVal);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error(`${label} in paise must be a non-negative integer.`);
    }
    return num;
  }
  if (rupeesVal === undefined || rupeesVal === null || rupeesVal === "") {
    throw new Error(`${label} is required.`);
  }
  const num = Number(rupeesVal);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label} must be zero or positive.`);
  }
  return num === 0 ? 0 : rupeesToPaise(num);
};

// LIST SAVINGS PRODUCTS (AUTO-SEEDS DEFAULTS IF EMPTY)
export const getSavingsProducts = async (req, res) => {
  try {
    await ensureDefaultSavingsProducts(req.user?._id);

    const filter = {};
    if (req.query.status) {
      if (!["active", "inactive"].includes(req.query.status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid product status filter.",
        });
      }
      filter.status = req.query.status;
    }

    if (req.query.accountType) {
      if (!PRODUCT_ACCOUNT_TYPES.includes(req.query.accountType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid accountType filter.",
        });
      }
      filter.accountType = req.query.accountType;
    }

    const products = await SavingsProduct.find(filter)
      .sort({ accountType: -1, isDefault: -1, minimumBalancePaise: 1, productCode: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: products.map(formatSavingsProduct),
    });
  } catch (error) {
    console.error("Get savings products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load savings products.",
    });
  }
};

// SEED DEFAULT SAVINGS PRODUCTS
export const seedSavingsProducts = async (req, res) => {
  try {
    let createdCount = 0;
    for (const item of DEFAULT_SAVINGS_PRODUCTS) {
      const exists = await SavingsProduct.exists({ productCode: item.productCode });
      if (!exists) {
        await SavingsProduct.create({ ...item, createdBy: req.user._id });
        createdCount += 1;
      }
    }

    const products = await SavingsProduct.find()
      .sort({ isDefault: -1, minimumBalancePaise: 1, productCode: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      message:
        createdCount > 0
          ? `Seeded ${createdCount} default savings product(s).`
          : "Default savings products already exist.",
      data: products.map(formatSavingsProduct),
    });
  } catch (error) {
    console.error("Seed savings products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to seed default savings products.",
    });
  }
};

// CREATE SAVINGS PRODUCT
export const createSavingsProduct = async (req, res) => {
  try {
    const {
      productCode,
      productName,
      accountType = "savings",
      schemeCategory,
      description = "",
      minimumBalance,
      minimumBalancePaise: rawMinPaise,
      interestRate,
      agentCommissionPercent = 0,
      dailyWithdrawalLimit,
      dailyWithdrawalLimitPaise: rawWdPaise,
      dailyTransferLimit,
      dailyTransferLimitPaise: rawTrfPaise,
      portalEligible = true,
      allowJoint = true,
      allowMinor = false,
      minCustomerAge = 0,
      maxCustomerAge = null,
    } = req.body;

    if (!productCode?.trim() || !productName?.trim() || !schemeCategory) {
      return res.status(400).json({
        success: false,
        message: "Product code, product name, and scheme category are required.",
      });
    }

    if (!PRODUCT_ACCOUNT_TYPES.includes(accountType)) {
      return res.status(400).json({
        success: false,
        message: "Account type must be savings or current.",
      });
    }

    if (!SCHEME_CATEGORIES.includes(schemeCategory)) {
      return res.status(400).json({
        success: false,
        message: "Invalid scheme category.",
      });
    }

    const parsedRate = Number(interestRate);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 20) {
      return res.status(400).json({
        success: false,
        message: "Interest rate must be between 0% and 20%.",
      });
    }

    const parsedCommission = Number(agentCommissionPercent ?? 0);
    if (!Number.isFinite(parsedCommission) || parsedCommission < 0 || parsedCommission > 25) {
      return res.status(400).json({
        success: false,
        message: "Agent commission must be between 0% and 25%.",
      });
    }

    let minBalPaise;
    let wdLimitPaise;
    let trfLimitPaise;
    try {
      minBalPaise = parseNonNegativePaise(minimumBalance, rawMinPaise, "Minimum balance");
      wdLimitPaise = parseNonNegativePaise(
        dailyWithdrawalLimit,
        rawWdPaise,
        "Daily withdrawal limit"
      );
      trfLimitPaise = parseNonNegativePaise(
        dailyTransferLimit,
        rawTrfPaise,
        "Daily transfer limit"
      );
    } catch (parseErr) {
      return res.status(400).json({
        success: false,
        message: parseErr.message,
      });
    }

    const parsedMinAge = Number(minCustomerAge || 0);
    const parsedMaxAge =
      maxCustomerAge !== null && maxCustomerAge !== undefined && maxCustomerAge !== ""
        ? Number(maxCustomerAge)
        : null;

    if (!Number.isInteger(parsedMinAge) || parsedMinAge < 0 || parsedMinAge > 120) {
      return res.status(400).json({
        success: false,
        message: "Minimum customer age must be an integer between 0 and 120.",
      });
    }

    if (
      parsedMaxAge !== null &&
      (!Number.isInteger(parsedMaxAge) || parsedMaxAge < parsedMinAge || parsedMaxAge > 120)
    ) {
      return res.status(400).json({
        success: false,
        message: "Maximum customer age must be >= minimum customer age and <= 120.",
      });
    }

    const product = await SavingsProduct.create({
      productCode: productCode.trim().toUpperCase(),
      productName: productName.trim(),
      accountType,
      schemeCategory,
      description: String(description || "").trim(),
      minimumBalancePaise: minBalPaise,
      interestRate: parsedRate,
      agentCommissionPercent: parsedCommission,
      dailyWithdrawalLimitPaise: wdLimitPaise,
      dailyTransferLimitPaise: trfLimitPaise,
      portalEligible: Boolean(portalEligible),
      allowJoint: Boolean(allowJoint),
      allowMinor: Boolean(allowMinor),
      minCustomerAge: parsedMinAge,
      maxCustomerAge: parsedMaxAge,
      createdBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Savings product created successfully.",
      data: formatSavingsProduct(product),
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "A savings product with this code already exists.",
      });
    }
    if (error?.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Validation failed.",
      });
    }
    console.error("Create savings product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create savings product.",
    });
  }
};

// TOGGLE SAVINGS PRODUCT STATUS
export const updateSavingsProductStatus = async (req, res) => {
  try {
    const { productId } = req.params;
    const { status } = req.body;

    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid savings product ID.",
      });
    }

    if (!["active", "inactive"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be active or inactive.",
      });
    }

    const product = await SavingsProduct.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Savings product not found.",
      });
    }

    product.status = status;
    product.updatedBy = req.user._id;
    await product.save();

    return res.status(200).json({
      success: true,
      message: `Savings product marked ${status}.`,
      data: formatSavingsProduct(product),
    });
  } catch (error) {
    console.error("Update savings product status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update savings product status.",
    });
  }
};

// UPDATE SAVINGS PRODUCT RATES / COMMISSION
export const updateSavingsProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid savings product ID.",
      });
    }

    const product = await SavingsProduct.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Savings product not found.",
      });
    }

    if (req.body.interestRate !== undefined) {
      const parsedRate = Number(req.body.interestRate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 20) {
        return res.status(400).json({
          success: false,
          message: "Interest rate must be between 0% and 20%.",
        });
      }
      product.interestRate = parsedRate;
    }

    if (req.body.agentCommissionPercent !== undefined) {
      const parsedCommission = Number(req.body.agentCommissionPercent);
      if (
        !Number.isFinite(parsedCommission) ||
        parsedCommission < 0 ||
        parsedCommission > 25
      ) {
        return res.status(400).json({
          success: false,
          message: "Agent commission must be between 0% and 25%.",
        });
      }
      product.agentCommissionPercent = parsedCommission;
    }

    if (req.body.productName !== undefined && String(req.body.productName).trim()) {
      product.productName = String(req.body.productName).trim();
    }

    product.updatedBy = req.user._id;
    await product.save();

    return res.status(200).json({
      success: true,
      message: "Savings product updated successfully.",
      data: formatSavingsProduct(product),
    });
  } catch (error) {
    console.error("Update savings product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update savings product.",
    });
  }
};
