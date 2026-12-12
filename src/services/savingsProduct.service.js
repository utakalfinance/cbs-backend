import SavingsProduct from "../models/SavingsProduct.js";
import { LedgerError } from "../utils/LedgerError.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";
import { assertValidObjectId } from "./makerChecker.service.js";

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
      throw new LedgerError(`${label} in paise must be a non-negative integer.`, 400);
    }
    return num;
  }
  if (rupeesVal === undefined || rupeesVal === null || rupeesVal === "") {
    throw new LedgerError(`${label} is required.`, 400);
  }
  const num = Number(rupeesVal);
  if (!Number.isFinite(num) || num < 0) {
    throw new LedgerError(`${label} must be zero or positive.`, 400);
  }
  try {
    return num === 0 ? 0 : rupeesToPaise(num);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

const validateBoundedNumber = (value, { min, max, label }) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new LedgerError(`${label} must be between ${min}% and ${max}%.`, 400);
  }
  return parsed;
};

export const listSavingsProducts = async ({ userId, query }) => {
  await ensureDefaultSavingsProducts(userId);

  const filter = {};
  if (query.status) {
    if (!["active", "inactive"].includes(query.status)) {
      throw new LedgerError("Invalid product status filter.", 400);
    }
    filter.status = query.status;
  }

  if (query.accountType) {
    if (!PRODUCT_ACCOUNT_TYPES.includes(query.accountType)) {
      throw new LedgerError("Invalid accountType filter.", 400);
    }
    filter.accountType = query.accountType;
  }

  const products = await SavingsProduct.find(filter)
    .sort({ accountType: -1, isDefault: -1, minimumBalancePaise: 1, productCode: 1 })
    .lean();

  return products.map(formatSavingsProduct);
};

export const seedDefaultSavingsProducts = async (userId) => {
  const createdCount = await ensureDefaultSavingsProducts(userId);
  const products = await SavingsProduct.find()
    .sort({ isDefault: -1, minimumBalancePaise: 1, productCode: 1 })
    .lean();

  return {
    createdCount,
    products: products.map(formatSavingsProduct),
  };
};

export const createSavingsProductForUser = async ({ body, userId }) => {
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
  } = body;

  if (!productCode?.trim() || !productName?.trim() || !schemeCategory) {
    throw new LedgerError(
      "Product code, product name, and scheme category are required.",
      400
    );
  }

  if (!PRODUCT_ACCOUNT_TYPES.includes(accountType)) {
    throw new LedgerError("Account type must be savings or current.", 400);
  }

  if (!SCHEME_CATEGORIES.includes(schemeCategory)) {
    throw new LedgerError("Invalid scheme category.", 400);
  }

  const parsedRate = validateBoundedNumber(interestRate, {
    min: 0,
    max: 20,
    label: "Interest rate",
  });
  const parsedCommission = validateBoundedNumber(agentCommissionPercent ?? 0, {
    min: 0,
    max: 25,
    label: "Agent commission",
  });

  const minBalPaise = parseNonNegativePaise(
    minimumBalance,
    rawMinPaise,
    "Minimum balance"
  );
  const wdLimitPaise = parseNonNegativePaise(
    dailyWithdrawalLimit,
    rawWdPaise,
    "Daily withdrawal limit"
  );
  const trfLimitPaise = parseNonNegativePaise(
    dailyTransferLimit,
    rawTrfPaise,
    "Daily transfer limit"
  );

  const parsedMinAge = Number(minCustomerAge || 0);
  const parsedMaxAge =
    maxCustomerAge !== null && maxCustomerAge !== undefined && maxCustomerAge !== ""
      ? Number(maxCustomerAge)
      : null;

  if (!Number.isInteger(parsedMinAge) || parsedMinAge < 0 || parsedMinAge > 120) {
    throw new LedgerError(
      "Minimum customer age must be an integer between 0 and 120.",
      400
    );
  }

  if (
    parsedMaxAge !== null &&
    (!Number.isInteger(parsedMaxAge) ||
      parsedMaxAge < parsedMinAge ||
      parsedMaxAge > 120)
  ) {
    throw new LedgerError(
      "Maximum customer age must be >= minimum customer age and <= 120.",
      400
    );
  }

  try {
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
      createdBy: userId,
    });

    return formatSavingsProduct(product);
  } catch (error) {
    if (error?.code === 11000) {
      throw new LedgerError(
        "A savings product with this code already exists.",
        409
      );
    }
    if (error?.name === "ValidationError") {
      throw new LedgerError(
        Object.values(error.errors)[0]?.message || "Validation failed.",
        400
      );
    }
    throw error;
  }
};

export const toggleSavingsProductStatusForUser = async ({
  productId,
  status,
  userId,
}) => {
  assertValidObjectId(productId, "Invalid savings product ID.");

  if (!["active", "inactive"].includes(status)) {
    throw new LedgerError("Status must be active or inactive.", 400);
  }

  const product = await SavingsProduct.findById(productId);
  if (!product) {
    throw new LedgerError("Savings product not found.", 404);
  }

  product.status = status;
  product.updatedBy = userId;
  await product.save();

  return formatSavingsProduct(product);
};

export const updateSavingsProductForUser = async ({
  productId,
  body,
  userId,
}) => {
  assertValidObjectId(productId, "Invalid savings product ID.");

  const product = await SavingsProduct.findById(productId);
  if (!product) {
    throw new LedgerError("Savings product not found.", 404);
  }

  if (body.interestRate !== undefined) {
    product.interestRate = validateBoundedNumber(body.interestRate, {
      min: 0,
      max: 20,
      label: "Interest rate",
    });
  }

  if (body.agentCommissionPercent !== undefined) {
    product.agentCommissionPercent = validateBoundedNumber(
      body.agentCommissionPercent,
      { min: 0, max: 25, label: "Agent commission" }
    );
  }

  if (body.productName !== undefined && String(body.productName).trim()) {
    product.productName = String(body.productName).trim();
  }

  product.updatedBy = userId;
  await product.save();

  return formatSavingsProduct(product);
};
