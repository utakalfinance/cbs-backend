import { handleServiceError } from "../services/makerChecker.service.js";
import {
  createSavingsProductForUser,
  DEFAULT_SAVINGS_PRODUCTS,
  ensureDefaultSavingsProducts,
  formatSavingsProduct,
  listSavingsProducts,
  seedDefaultSavingsProducts,
  toggleSavingsProductStatusForUser,
  updateSavingsProductForUser,
} from "../services/savingsProduct.service.js";

export {
  DEFAULT_SAVINGS_PRODUCTS,
  ensureDefaultSavingsProducts,
  formatSavingsProduct,
};

// LIST SAVINGS PRODUCTS (AUTO-SEEDS DEFAULTS IF EMPTY)
export const getSavingsProducts = async (req, res) => {
  try {
    const data = await listSavingsProducts({
      userId: req.user?._id,
      query: req.query,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get savings products error:",
      fallbackMessage: "Failed to load savings products.",
    });
  }
};

// SEED DEFAULT SAVINGS PRODUCTS
export const seedSavingsProducts = async (req, res) => {
  try {
    const { createdCount, products } = await seedDefaultSavingsProducts(
      req.user._id
    );

    return res.status(200).json({
      success: true,
      message:
        createdCount > 0
          ? `Seeded ${createdCount} default savings product(s).`
          : "Default savings products already exist.",
      data: products,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Seed savings products error:",
      fallbackMessage: "Failed to seed default savings products.",
    });
  }
};

// CREATE SAVINGS PRODUCT
export const createSavingsProduct = async (req, res) => {
  try {
    const data = await createSavingsProductForUser({
      body: req.body,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Savings product created successfully.",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create savings product error:",
      fallbackMessage: "Failed to create savings product.",
    });
  }
};

// TOGGLE SAVINGS PRODUCT STATUS
export const updateSavingsProductStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const data = await toggleSavingsProductStatusForUser({
      productId: req.params.productId,
      status,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: `Savings product marked ${status}.`,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update savings product status error:",
      fallbackMessage: "Failed to update savings product status.",
    });
  }
};

// UPDATE SAVINGS PRODUCT RATES / COMMISSION
export const updateSavingsProduct = async (req, res) => {
  try {
    const data = await updateSavingsProductForUser({
      productId: req.params.productId,
      body: req.body,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: "Savings product updated successfully.",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update savings product error:",
      fallbackMessage: "Failed to update savings product.",
    });
  }
};
