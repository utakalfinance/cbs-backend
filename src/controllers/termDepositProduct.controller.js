import mongoose from "mongoose";
import TermDepositProduct from "../models/TermDepositProduct.js";

export const DEFAULT_TERM_DEPOSIT_PRODUCTS = [
  {
    productCode: "RD-1",
    productName: "Recurring Deposit 1 Year",
    depositType: "rd",
    tenureMonths: 12,
    interestRate: 6.0,
    agentCommissionPercent: 4.0,
  },
  {
    productCode: "RD-2",
    productName: "Recurring Deposit 2 Years",
    depositType: "rd",
    tenureMonths: 24,
    interestRate: 7.0,
    agentCommissionPercent: 4.5,
  },
  {
    productCode: "RD-3",
    productName: "Recurring Deposit 3 Years",
    depositType: "rd",
    tenureMonths: 36,
    interestRate: 8.0,
    agentCommissionPercent: 5.0,
  },
  {
    productCode: "RD-5",
    productName: "Recurring Deposit 5 Years",
    depositType: "rd",
    tenureMonths: 60,
    interestRate: 9.0,
    agentCommissionPercent: 6.0,
  },
  {
    productCode: "FD-1",
    productName: "Fixed Deposit 1 Year",
    depositType: "fd",
    tenureMonths: 12,
    interestRate: 7.0,
    agentCommissionPercent: 3.0,
  },
  {
    productCode: "FD-3",
    productName: "Fixed Deposit 3 Years",
    depositType: "fd",
    tenureMonths: 36,
    interestRate: 8.0,
    agentCommissionPercent: 4.0,
  },
  {
    productCode: "FD-5",
    productName: "Fixed Deposit 5 Years",
    depositType: "fd",
    tenureMonths: 60,
    interestRate: 10.0,
    agentCommissionPercent: 5.0,
  },
];

export const ensureDefaultTermDepositProducts = async (userId = null) => {
  const existingCount = await TermDepositProduct.countDocuments();
  if (existingCount > 0) return 0;

  let created = 0;
  for (const item of DEFAULT_TERM_DEPOSIT_PRODUCTS) {
    const exists = await TermDepositProduct.exists({ productCode: item.productCode });
    if (!exists) {
      await TermDepositProduct.create({ ...item, createdBy: userId });
      created += 1;
    }
  }
  return created;
};

export const getTermDepositProducts = async (req, res) => {
  try {
    await ensureDefaultTermDepositProducts(req.user?._id || null);

    const filter = {};
    if (req.query.depositType) {
      if (!["fd", "rd"].includes(req.query.depositType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid depositType filter. Use fd or rd.",
        });
      }
      filter.depositType = req.query.depositType;
    }
    if (req.query.status) {
      if (!["active", "inactive"].includes(req.query.status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid status filter.",
        });
      }
      filter.status = req.query.status;
    }

    const products = await TermDepositProduct.find(filter)
      .sort({ depositType: -1, tenureMonths: 1, productCode: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: products,
    });
  } catch (error) {
    console.error("Get term deposit products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load term deposit schemes.",
    });
  }
};

export const seedTermDepositProducts = async (req, res) => {
  try {
    let createdCount = 0;
    for (const item of DEFAULT_TERM_DEPOSIT_PRODUCTS) {
      const exists = await TermDepositProduct.exists({ productCode: item.productCode });
      if (!exists) {
        await TermDepositProduct.create({ ...item, createdBy: req.user._id });
        createdCount += 1;
      }
    }

    const products = await TermDepositProduct.find()
      .sort({ depositType: -1, tenureMonths: 1, productCode: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      message:
        createdCount > 0
          ? `Seeded ${createdCount} term deposit scheme(s).`
          : "Default term deposit schemes already exist.",
      data: products,
    });
  } catch (error) {
    console.error("Seed term deposit products error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to seed term deposit schemes.",
    });
  }
};

export const createTermDepositProduct = async (req, res) => {
  try {
    const {
      productCode,
      productName,
      depositType,
      tenureMonths,
      interestRate,
      agentCommissionPercent = 0,
    } = req.body;

    if (!productCode?.trim() || !productName?.trim() || !["fd", "rd"].includes(depositType)) {
      return res.status(400).json({
        success: false,
        message: "Product code, name, and deposit type (fd or rd) are required.",
      });
    }

    const parsedTenure = Number.parseInt(tenureMonths, 10);
    if (!Number.isInteger(parsedTenure) || parsedTenure < 1 || parsedTenure > 120) {
      return res.status(400).json({
        success: false,
        message: "Tenure must be an integer between 1 and 120 months.",
      });
    }

    const parsedRate = Number(interestRate);
    if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 30) {
      return res.status(400).json({
        success: false,
        message: "Interest rate must be between 0% and 30%.",
      });
    }

    const parsedComm = Number(agentCommissionPercent ?? 0);
    if (!Number.isFinite(parsedComm) || parsedComm < 0 || parsedComm > 25) {
      return res.status(400).json({
        success: false,
        message: "Agent commission must be between 0% and 25%.",
      });
    }

    const product = await TermDepositProduct.create({
      productCode: productCode.trim().toUpperCase(),
      productName: productName.trim(),
      depositType,
      tenureMonths: parsedTenure,
      interestRate: parsedRate,
      agentCommissionPercent: parsedComm,
      createdBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Term deposit scheme created successfully.",
      data: product,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "A term deposit scheme with this code already exists.",
      });
    }
    console.error("Create term deposit product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create term deposit scheme.",
    });
  }
};

export const updateTermDepositProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid term deposit scheme ID.",
      });
    }

    const product = await TermDepositProduct.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Term deposit scheme not found.",
      });
    }

    if (req.body.productName !== undefined && String(req.body.productName).trim()) {
      product.productName = String(req.body.productName).trim();
    }

    if (req.body.tenureMonths !== undefined) {
      const parsedTenure = Number.parseInt(req.body.tenureMonths, 10);
      if (!Number.isInteger(parsedTenure) || parsedTenure < 1 || parsedTenure > 120) {
        return res.status(400).json({
          success: false,
          message: "Tenure must be an integer between 1 and 120 months.",
        });
      }
      product.tenureMonths = parsedTenure;
    }

    if (req.body.interestRate !== undefined) {
      const parsedRate = Number(req.body.interestRate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 30) {
        return res.status(400).json({
          success: false,
          message: "Interest rate must be between 0% and 30%.",
        });
      }
      product.interestRate = parsedRate;
    }

    if (req.body.agentCommissionPercent !== undefined) {
      const parsedComm = Number(req.body.agentCommissionPercent);
      if (!Number.isFinite(parsedComm) || parsedComm < 0 || parsedComm > 25) {
        return res.status(400).json({
          success: false,
          message: "Agent commission must be between 0% and 25%.",
        });
      }
      product.agentCommissionPercent = parsedComm;
    }

    product.updatedBy = req.user._id;
    await product.save();

    return res.status(200).json({
      success: true,
      message: "Term deposit scheme updated successfully.",
      data: product,
    });
  } catch (error) {
    console.error("Update term deposit product error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update term deposit scheme.",
    });
  }
};

export const updateTermDepositProductStatus = async (req, res) => {
  try {
    const { productId } = req.params;
    const { status } = req.body;

    if (!mongoose.isValidObjectId(productId) || !["active", "inactive"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid scheme ID or status.",
      });
    }

    const product = await TermDepositProduct.findByIdAndUpdate(
      productId,
      { $set: { status, updatedBy: req.user._id } },
      { new: true }
    );
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Term deposit scheme not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message: `Term deposit scheme marked ${status}.`,
      data: product,
    });
  } catch (error) {
    console.error("Update term deposit product status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update term deposit scheme status.",
    });
  }
};
