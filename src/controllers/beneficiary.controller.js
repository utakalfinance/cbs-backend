import mongoose from "mongoose";
import Account from "../models/Account.js";
import Beneficiary from "../models/Beneficiary.js";
import Customer from "../models/Customer.js";
import {
  canBypassBranchScope,
  resolveUserBranch,
} from "../services/branchScope.service.js";
import { LedgerError } from "../services/ledger.service.js";

const BENEFICIARY_POPULATE = [
  {
    path: "customer",
    select: "customerCode fullName phone homeBranch",
    populate: { path: "homeBranch", select: "branchCode branchName" },
  },
  {
    path: "internalAccount",
    select: "accountNumber accountType status branch",
    populate: { path: "branch", select: "branchCode branchName" },
  },
  { path: "createdBy", select: "name employeeId" },
];

const assertCustomerBranchAccess = async (user, customer) => {
  if (canBypassBranchScope(user)) return;
  const branch = await resolveUserBranch(user);
  if (!branch) {
    throw new LedgerError(
      "Access denied: your staff profile is not assigned to a branch.",
      403
    );
  }
  const custBranchId = customer?.homeBranch?._id || customer?.homeBranch;
  if (!custBranchId || custBranchId.toString() !== branch._id.toString()) {
    throw new LedgerError(
      "Access denied: customer belongs to a different branch.",
      403
    );
  }
};

// CREATE BENEFICIARY
export const createBeneficiary = async (req, res) => {
  try {
    const {
      customerId,
      beneficiaryName,
      nickname,
      transferChannel,
      internalAccountId,
      accountNumber,
      confirmAccountNumber,
      ifscCode,
      bankName,
      upiId,
    } = req.body;

    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        success: false,
        message: "Valid customer ID is required",
      });
    }

    if (!beneficiaryName?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Beneficiary name is required",
      });
    }

    if (
      !["internal", "neft", "rtgs", "imps", "upi"].includes(transferChannel)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer channel",
      });
    }

    const customer = await Customer.findOne({
      _id: customerId,
      status: "active",
    });
    if (!customer) {
      return res.status(404).json({
        success: false,
        message: "Active customer not found",
      });
    }

    await assertCustomerBranchAccess(req.user, customer);

    let resolvedAccountNumber = accountNumber?.trim() || "";
    let internalAccount = null;

    if (transferChannel === "internal") {
      if (
        !internalAccountId ||
        !mongoose.Types.ObjectId.isValid(internalAccountId)
      ) {
        return res.status(400).json({
          success: false,
          message: "Valid internal destination account is required",
        });
      }

      const targetAcc = await Account.findOne({
        _id: internalAccountId,
        status: "active",
      });
      if (!targetAcc) {
        return res.status(404).json({
          success: false,
          message: "Active internal account not found",
        });
      }

      if (targetAcc.customer?.toString() === customer._id.toString()) {
        return res.status(400).json({
          success: false,
          message:
            "Cannot add the owner customer's own account as a beneficiary. Self-transfers can be made directly in Fund Transfers.",
        });
      }

      internalAccount = targetAcc._id;
      resolvedAccountNumber = targetAcc.accountNumber;
    } else if (transferChannel !== "upi") {
      if (
        confirmAccountNumber !== undefined &&
        String(confirmAccountNumber).trim() !== "" &&
        String(confirmAccountNumber).trim() !== resolvedAccountNumber
      ) {
        return res.status(400).json({
          success: false,
          message: "Account number and Confirm Account Number do not match.",
        });
      }
    }

    const cleanIfsc = ifscCode?.trim().toUpperCase() || "";
    const cleanUpi = upiId?.trim().toLowerCase() || "";

    const dupQuery = {
      customer: customer._id,
      transferChannel,
    };
    if (transferChannel === "internal") {
      dupQuery.internalAccount = internalAccount;
    } else if (transferChannel === "upi") {
      dupQuery.upiId = cleanUpi;
    } else {
      dupQuery.accountNumber = resolvedAccountNumber;
      dupQuery.ifscCode = cleanIfsc;
    }

    const existingDup = await Beneficiary.findOne(dupQuery).lean();
    if (existingDup) {
      return res.status(409).json({
        success: false,
        message: "This beneficiary already exists for the selected customer.",
      });
    }

    const now = new Date();
    const beneficiary = await Beneficiary.create({
      customer: customer._id,
      beneficiaryName: beneficiaryName.trim(),
      nickname: nickname?.trim() || "",
      transferChannel,
      internalAccount,
      accountNumber: resolvedAccountNumber,
      ifscCode: cleanIfsc,
      bankName: bankName?.trim() || "",
      upiId: cleanUpi,
      coolingPeriodEndsAt: new Date(now.getTime() + 30 * 60 * 1000),
      verifiedBy: req.user._id,
      verifiedAt: now,
      createdBy: req.user._id,
    });

    const populated = await Beneficiary.findById(beneficiary._id).populate(
      BENEFICIARY_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Beneficiary added successfully",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    if (error?.name === "ValidationError") {
      const firstMsg = Object.values(error.errors)[0]?.message;
      return res.status(400).json({
        success: false,
        message: firstMsg || "Validation failed",
      });
    }

    console.error("Create beneficiary error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to add beneficiary",
    });
  }
};

// GET BENEFICIARIES (BRANCH-SCOPED)
export const getBeneficiaries = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 20)
    );

    const { customerId, transferChannel, status, search } = req.query;
    const conditions = [];

    if (!canBypassBranchScope(req.user)) {
      const branch = await resolveUserBranch(req.user);
      if (!branch) {
        return res.status(403).json({
          success: false,
          message:
            "Access denied: your staff profile is not assigned to a branch.",
        });
      }
      const branchCustomerIds = await Customer.find({
        homeBranch: branch._id,
      })
        .select("_id")
        .lean();
      conditions.push({
        customer: { $in: branchCustomerIds.map((c) => c._id) },
      });
    }

    if (customerId) {
      if (!mongoose.Types.ObjectId.isValid(customerId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid customer ID",
        });
      }
      conditions.push({ customer: customerId });
    }

    if (transferChannel) {
      conditions.push({ transferChannel });
    }

    if (status) {
      conditions.push({ status });
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = { $regex: escaped, $options: "i" };

      const matchedCustomers = await Customer.find({
        $or: [{ fullName: regex }, { customerCode: regex }],
      })
        .select("_id")
        .limit(30)
        .lean();

      const orClauses = [
        { beneficiaryName: regex },
        { nickname: regex },
        { accountNumber: regex },
        { upiId: regex },
        { ifscCode: regex },
        { bankName: regex },
      ];
      if (matchedCustomers.length > 0) {
        orClauses.push({
          customer: { $in: matchedCustomers.map((c) => c._id) },
        });
      }
      conditions.push({ $or: orClauses });
    }

    const filter = conditions.length > 0 ? { $and: conditions } : {};

    const [beneficiaries, total] = await Promise.all([
      Beneficiary.find(filter)
        .populate(BENEFICIARY_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),

      Beneficiary.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: beneficiaries,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("Get beneficiaries error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch beneficiaries",
    });
  }
};

// UPDATE BENEFICIARY STATUS (BRANCH-SCOPED)
export const updateBeneficiaryStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid beneficiary ID",
      });
    }

    if (!["active", "inactive"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be active or inactive",
      });
    }

    const existing = await Beneficiary.findById(id).populate(
      "customer",
      "homeBranch"
    );
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Beneficiary not found",
      });
    }

    await assertCustomerBranchAccess(req.user, existing.customer);

    existing.status = status;
    existing.updatedBy = req.user._id;
    await existing.save();

    const populated = await Beneficiary.findById(existing._id).populate(
      BENEFICIARY_POPULATE
    );

    return res.status(200).json({
      success: true,
      message: "Beneficiary status updated",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Update beneficiary status error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update beneficiary status",
    });
  }
};
