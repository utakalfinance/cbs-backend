import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import Employee from "../models/Employee.js";
import User from "../models/user.model.js";
import { rupeesToPaise } from "../utils/money.js";

const BRANCH_POPULATE = [
  { path: "manager", select: "name email employeeId role branchCode" },
  { path: "createdBy", select: "name employeeId" },
  { path: "updatedBy", select: "name employeeId" },
];

const parseCashLimitPaise = (cashLimit, cashLimitPaise) => {
  if (cashLimitPaise !== undefined && cashLimitPaise !== null && cashLimitPaise !== "") {
    const parsed = Number(cashLimitPaise);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error("Cash limit in paise must be a non-negative integer");
    }
    return parsed;
  }

  if (cashLimit === undefined || cashLimit === null || cashLimit === "") {
    return undefined;
  }

  const numeric = Number(cashLimit);
  if (Number.isFinite(numeric) && numeric === 0) {
    return 0;
  }

  return rupeesToPaise(cashLimit);
};

const handleBranchError = (res, error, fallbackMessage) => {
  if (error.name === "ValidationError") {
    const firstMsg =
      Object.values(error.errors)[0]?.message || "Validation error";
    return res.status(400).json({ success: false, message: firstMsg });
  }
  if (error.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || "field";
    return res.status(400).json({
      success: false,
      message: `Duplicate value for ${field}: already exists`,
    });
  }
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || fallbackMessage,
  });
};

// CREATE BRANCH (Super Admin)
export const createBranch = async (req, res) => {
  try {
    const {
      branchCode,
      branchName,
      ifscCode,
      micrCode,
      branchType = "urban",
      isHeadOffice = false,
      phone,
      email,
      address,
      manager,
      openingDate,
      workingHours,
      cashLimit,
      cashLimitPaise,
    } = req.body;

    if (
      !branchCode?.trim() ||
      !branchName?.trim() ||
      !ifscCode?.trim() ||
      !phone?.trim() ||
      !email?.trim() ||
      !address?.line1?.trim() ||
      !address?.city?.trim() ||
      !address?.state?.trim() ||
      !address?.pincode?.trim()
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Branch code, name, IFSC code, phone, email, and complete address are required",
      });
    }

    const normalizedCode = branchCode.trim().toUpperCase();
    const normalizedIfsc = ifscCode.trim().toUpperCase();
    const resolvedIsHeadOffice = Boolean(isHeadOffice) || branchType === "head_office";

    if (resolvedIsHeadOffice) {
      const existingHO = await Branch.findOne({ isHeadOffice: true });
      if (existingHO) {
        return res.status(400).json({
          success: false,
          message: `A Head Office branch (${existingHO.branchCode}) already exists`,
        });
      }
    }

    let managerId = null;
    if (manager) {
      if (!mongoose.Types.ObjectId.isValid(manager)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid branch manager user ID" });
      }
      const managerUser = await User.findById(manager);
      if (!managerUser || managerUser.status !== "active") {
        return res.status(400).json({
          success: false,
          message: "Selected manager must be an active user",
        });
      }
      managerId = managerUser._id;
    }

    let resolvedCashLimitPaise;
    try {
      resolvedCashLimitPaise = parseCashLimitPaise(cashLimit, cashLimitPaise);
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    const branch = await Branch.create({
      branchCode: normalizedCode,
      branchName: branchName.trim(),
      ifscCode: normalizedIfsc,
      micrCode: micrCode?.trim() || undefined,
      branchType: resolvedIsHeadOffice ? "head_office" : branchType,
      isHeadOffice: resolvedIsHeadOffice,
      phone: phone.trim(),
      email: email.trim().toLowerCase(),
      address: {
        line1: address.line1.trim(),
        city: address.city.trim(),
        state: address.state.trim(),
        pincode: address.pincode.trim(),
      },
      manager: managerId,
      openingDate: openingDate ? new Date(openingDate) : new Date(),
      workingHours: workingHours?.trim() || undefined,
      ...(resolvedCashLimitPaise !== undefined
        ? { cashLimitPaise: resolvedCashLimitPaise }
        : {}),
      createdBy: req.user._id,
    });

    const populated = await Branch.findById(branch._id).populate(BRANCH_POPULATE);

    return res.status(201).json({
      success: true,
      message: "Branch created successfully",
      data: populated,
    });
  } catch (error) {
    return handleBranchError(res, error, "Failed to create branch");
  }
};

// LIST BRANCHES WITH SEARCH, FILTERS & STAFF COUNTS
export const getBranches = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || "20", 10)));
    const { status, branchType, city, state, search } = req.query;

    const filter = {};
    if (status?.trim()) filter.status = status.trim();
    if (branchType?.trim()) filter.branchType = branchType.trim();
    if (city?.trim()) filter["address.city"] = { $regex: city.trim(), $options: "i" };
    if (state?.trim()) filter["address.state"] = { $regex: state.trim(), $options: "i" };

    if (search?.trim()) {
      const regex = { $regex: search.trim(), $options: "i" };
      filter.$or = [
        { branchCode: regex },
        { branchName: regex },
        { ifscCode: regex },
        { "address.city": regex },
        { email: regex },
      ];
    }

    const [total, branches] = await Promise.all([
      Branch.countDocuments(filter),
      Branch.find(filter)
        .populate(BRANCH_POPULATE)
        .sort({ isHeadOffice: -1, branchCode: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    const branchCodes = branches.map((b) => b.branchCode);
    const staffCounts = branchCodes.length
      ? await Employee.aggregate([
          { $match: { branchCode: { $in: branchCodes } } },
          {
            $group: {
              _id: "$branchCode",
              totalStaff: { $sum: 1 },
              activeStaff: {
                $sum: { $cond: [{ $eq: ["$employmentStatus", "active"] }, 1, 0] },
              },
            },
          },
        ])
      : [];

    const countMap = new Map(staffCounts.map((c) => [c._id, c]));
    const enriched = branches.map((b) => {
      const stats = countMap.get(b.branchCode);
      return {
        ...b,
        staffCount: stats?.totalStaff || 0,
        activeStaffCount: stats?.activeStaff || 0,
      };
    });

    return res.status(200).json({
      success: true,
      data: enriched,
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (error) {
    return handleBranchError(res, error, "Failed to fetch branches");
  }
};

// GET SINGLE BRANCH DETAILS + STAFF ROSTER SUMMARY
export const getBranchById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid branch ID" });
    }

    const branch = await Branch.findById(id).populate(BRANCH_POPULATE).lean();
    if (!branch) {
      return res.status(404).json({ success: false, message: "Branch not found" });
    }

    const [staff, staffCount, activeStaffCount] = await Promise.all([
      Employee.find({ branchCode: branch.branchCode })
        .select("employeeId fullName designation department role employmentStatus")
        .sort({ fullName: 1 })
        .limit(25)
        .lean(),
      Employee.countDocuments({ branchCode: branch.branchCode }),
      Employee.countDocuments({
        branchCode: branch.branchCode,
        employmentStatus: "active",
      }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        ...branch,
        staffCount,
        activeStaffCount,
        staff,
      },
    });
  } catch (error) {
    return handleBranchError(res, error, "Failed to load branch details");
  }
};

// UPDATE BRANCH
export const updateBranch = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid branch ID" });
  }

  const session = await mongoose.startSession();
  try {
    let updatedBranch;

    await session.withTransaction(async () => {
      const existing = await Branch.findById(id).session(session);
      if (!existing) {
        const err = new Error("Branch not found");
        err.statusCode = 404;
        throw err;
      }

      const isSuperAdmin = req.user.role === "super_admin";

      if (!isSuperAdmin) {
        if (
          req.user.branchCode &&
          existing.branchCode !== req.user.branchCode.toUpperCase()
        ) {
          const err = new Error("You can only update your assigned branch");
          err.statusCode = 403;
          throw err;
        }

        const restrictedFields = [
          "branchCode",
          "ifscCode",
          "micrCode",
          "branchType",
          "isHeadOffice",
          "manager",
          "cashLimit",
          "cashLimitPaise",
        ];
        const attemptedRestricted = restrictedFields.some(
          (f) => req.body[f] !== undefined
        );
        if (attemptedRestricted) {
          const err = new Error(
            "Only Super Admin can modify branch code, IFSC, type, manager, or cash limits"
          );
          err.statusCode = 403;
          throw err;
        }
      }

      const prevBranchCode = existing.branchCode;
      const prevBranchName = existing.branchName;

      if (req.body.branchName !== undefined) {
        existing.branchName = String(req.body.branchName).trim();
      }
      if (req.body.phone !== undefined) {
        existing.phone = String(req.body.phone).trim();
      }
      if (req.body.email !== undefined) {
        existing.email = String(req.body.email).trim().toLowerCase();
      }
      if (req.body.workingHours !== undefined) {
        existing.workingHours = String(req.body.workingHours).trim();
      }
      if (req.body.openingDate !== undefined && req.body.openingDate) {
        existing.openingDate = new Date(req.body.openingDate);
      }

      if (req.body.address && typeof req.body.address === "object") {
        const addr = req.body.address;
        if (addr.line1 !== undefined) existing.address.line1 = String(addr.line1).trim();
        if (addr.city !== undefined) existing.address.city = String(addr.city).trim();
        if (addr.state !== undefined) existing.address.state = String(addr.state).trim();
        if (addr.pincode !== undefined) {
          existing.address.pincode = String(addr.pincode).trim();
        }
      }

      if (isSuperAdmin) {
        if (req.body.branchCode !== undefined) {
          existing.branchCode = String(req.body.branchCode).trim().toUpperCase();
        }
        if (req.body.ifscCode !== undefined) {
          existing.ifscCode = String(req.body.ifscCode).trim().toUpperCase();
        }
        if (req.body.micrCode !== undefined) {
          existing.micrCode = req.body.micrCode?.trim() || undefined;
        }
        if (req.body.branchType !== undefined) {
          existing.branchType = req.body.branchType;
        }
        if (req.body.isHeadOffice !== undefined) {
          const wantHO = Boolean(req.body.isHeadOffice);
          if (wantHO && !existing.isHeadOffice) {
            const otherHO = await Branch.findOne({
              isHeadOffice: true,
              _id: { $ne: existing._id },
            }).session(session);
            if (otherHO) {
              const err = new Error(
                `A Head Office branch (${otherHO.branchCode}) already exists`
              );
              err.statusCode = 400;
              throw err;
            }
          }
          existing.isHeadOffice = wantHO;
          if (wantHO) existing.branchType = "head_office";
        }
        if (req.body.manager !== undefined) {
          if (!req.body.manager) {
            existing.manager = null;
          } else {
            if (!mongoose.Types.ObjectId.isValid(req.body.manager)) {
              const err = new Error("Invalid branch manager user ID");
              err.statusCode = 400;
              throw err;
            }
            const mgr = await User.findById(req.body.manager).session(session);
            if (!mgr || mgr.status !== "active") {
              const err = new Error("Selected manager must be an active user");
              err.statusCode = 400;
              throw err;
            }
            existing.manager = mgr._id;
          }
        }
        if (
          req.body.cashLimit !== undefined ||
          req.body.cashLimitPaise !== undefined
        ) {
          try {
            const parsedLimit = parseCashLimitPaise(
              req.body.cashLimit,
              req.body.cashLimitPaise
            );
            if (parsedLimit !== undefined) {
              existing.cashLimitPaise = parsedLimit;
            }
          } catch (err) {
            err.statusCode = 400;
            throw err;
          }
        }
      }

      existing.updatedBy = req.user._id;
      await existing.save({ session });

      const codeChanged = existing.branchCode !== prevBranchCode;
      const nameChanged = existing.branchName !== prevBranchName;

      if (codeChanged || nameChanged) {
        const empUpdate = {};
        if (codeChanged) empUpdate.branchCode = existing.branchCode;
        if (nameChanged) empUpdate.branchName = existing.branchName;

        await Employee.updateMany(
          { branchCode: prevBranchCode },
          { $set: empUpdate },
          { session }
        );

        if (codeChanged) {
          await User.updateMany(
            { branchCode: prevBranchCode },
            { $set: { branchCode: existing.branchCode } },
            { session }
          );
        }
      }

      updatedBranch = await Branch.findById(existing._id)
        .populate(BRANCH_POPULATE)
        .session(session);
    });

    return res.status(200).json({
      success: true,
      message: "Branch updated successfully",
      data: updatedBranch,
    });
  } catch (error) {
    return handleBranchError(res, error, "Failed to update branch");
  } finally {
    await session.endSession();
  }
};

// UPDATE BRANCH STATUS (Super Admin)
export const updateBranchStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid branch ID" });
    }

    if (!["active", "inactive", "closed"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be active, inactive, or closed",
      });
    }

    const branch = await Branch.findById(id);
    if (!branch) {
      return res.status(404).json({ success: false, message: "Branch not found" });
    }

    if (branch.isHeadOffice && status === "closed") {
      return res.status(400).json({
        success: false,
        message: "Head Office branch cannot be closed",
      });
    }

    if (status === "closed") {
      const activeEmployees = await Employee.countDocuments({
        branchCode: branch.branchCode,
        employmentStatus: "active",
      });
      if (activeEmployees > 0) {
        return res.status(400).json({
          success: false,
          message: `Cannot close branch while ${activeEmployees} active employee(s) are assigned`,
        });
      }
    }

    branch.status = status;
    branch.updatedBy = req.user._id;
    await branch.save();

    const populated = await Branch.findById(branch._id).populate(BRANCH_POPULATE);

    return res.status(200).json({
      success: true,
      message: `Branch status updated to ${status}`,
      data: populated,
    });
  } catch (error) {
    return handleBranchError(res, error, "Failed to update branch status");
  }
};
