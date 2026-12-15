import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import Employee from "../models/Employee.js";
import User from "../models/user.model.js";
import { LedgerError } from "../utils/LedgerError.js";
import { rupeesToPaise } from "../utils/money.js";
import { assertValidObjectId } from "./makerChecker.service.js";

const BRANCH_POPULATE = [
  { path: "manager", select: "name email employeeId role branchCode" },
  { path: "createdBy", select: "name employeeId" },
  { path: "updatedBy", select: "name employeeId" },
];

const parseCashLimitPaise = (cashLimit, cashLimitPaise) => {
  if (
    cashLimitPaise !== undefined &&
    cashLimitPaise !== null &&
    cashLimitPaise !== ""
  ) {
    const parsed = Number(cashLimitPaise);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new LedgerError(
        "Cash limit in paise must be a non-negative integer",
        400
      );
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

  try {
    return rupeesToPaise(cashLimit);
  } catch (err) {
    throw new LedgerError(err.message, 400);
  }
};

const resolveActiveManagerId = async (managerId, session = null) => {
  assertValidObjectId(managerId, "Invalid branch manager user ID");
  const query = User.findById(managerId);
  if (session) query.session(session);
  const managerUser = await query;
  if (!managerUser || managerUser.status !== "active") {
    throw new LedgerError("Selected manager must be an active user", 400);
  }
  return managerUser._id;
};

const syncAssignedManagerBranch = async ({
  managerId,
  branchCode,
  branchName,
  session = null,
}) => {
  if (!managerId || !branchCode) return;
  const opts = session ? { session } : {};
  await User.findByIdAndUpdate(
    managerId,
    { $set: { branchCode } },
    opts
  );
  await Employee.updateOne(
    { user: managerId },
    { $set: { branchCode, branchName } },
    opts
  );
};

const rethrowBranchPersistenceError = (error) => {
  if (error?.name === "ValidationError") {
    const firstMsg =
      Object.values(error.errors)[0]?.message || "Validation error";
    throw new LedgerError(firstMsg, 400);
  }
  if (error?.code === 11000) {
    const field = Object.keys(error.keyPattern || {})[0] || "field";
    throw new LedgerError(`Duplicate value for ${field}: already exists`, 400);
  }
  throw error;
};

export const createBranchForUser = async ({ body, userId }) => {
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
  } = body;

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
    throw new LedgerError(
      "Branch code, name, IFSC code, phone, email, and complete address are required",
      400
    );
  }

  const normalizedCode = branchCode.trim().toUpperCase();
  const normalizedIfsc = ifscCode.trim().toUpperCase();
  const resolvedIsHeadOffice =
    Boolean(isHeadOffice) || branchType === "head_office";

  if (resolvedIsHeadOffice) {
    const existingHO = await Branch.findOne({ isHeadOffice: true });
    if (existingHO) {
      throw new LedgerError(
        `A Head Office branch (${existingHO.branchCode}) already exists`,
        400
      );
    }
  }

  const managerId = manager ? await resolveActiveManagerId(manager) : null;
  const resolvedCashLimitPaise = parseCashLimitPaise(cashLimit, cashLimitPaise);

  const session = await mongoose.startSession();
  try {
    let createdBranch;
    await session.withTransaction(async () => {
      const [branch] = await Branch.create(
        [
          {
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
            createdBy: userId,
          },
        ],
        { session }
      );

      if (managerId) {
        await syncAssignedManagerBranch({
          managerId,
          branchCode: branch.branchCode,
          branchName: branch.branchName,
          session,
        });
      }

      createdBranch = await Branch.findById(branch._id)
        .populate(BRANCH_POPULATE)
        .session(session);
    });

    return createdBranch;
  } catch (error) {
    rethrowBranchPersistenceError(error);
  } finally {
    await session.endSession();
  }
};

export const listBranchesWithStaffStats = async (query) => {
  const page = Math.max(1, parseInt(query.page || "1", 10));
  const limit = Math.min(100, Math.max(1, parseInt(query.limit || "20", 10)));
  const { status, branchType, city, state, search } = query;

  const filter = {};
  if (status?.trim()) filter.status = status.trim();
  if (branchType?.trim()) filter.branchType = branchType.trim();
  if (city?.trim()) filter["address.city"] = { $regex: city.trim(), $options: "i" };
  if (state?.trim()) {
    filter["address.state"] = { $regex: state.trim(), $options: "i" };
  }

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

  return {
    data: enriched,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit) || 1,
    },
  };
};

export const fetchBranchDetails = async (id) => {
  assertValidObjectId(id, "Invalid branch ID");

  const branch = await Branch.findById(id).populate(BRANCH_POPULATE).lean();
  if (!branch) {
    throw new LedgerError("Branch not found", 404);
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

  return {
    ...branch,
    staffCount,
    activeStaffCount,
    staff,
  };
};

export const updateBranchForUser = async ({ id, body, user }) => {
  assertValidObjectId(id, "Invalid branch ID");

  const session = await mongoose.startSession();
  try {
    let updatedBranch;

    await session.withTransaction(async () => {
      const existing = await Branch.findById(id).session(session);
      if (!existing) {
        throw new LedgerError("Branch not found", 404);
      }

      const isSuperAdmin = user.role === "super_admin";

      if (!isSuperAdmin) {
        if (
          user.branchCode &&
          existing.branchCode !== user.branchCode.toUpperCase()
        ) {
          throw new LedgerError("You can only update your assigned branch", 403);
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
        if (restrictedFields.some((f) => body[f] !== undefined)) {
          throw new LedgerError(
            "Only Super Admin can modify branch code, IFSC, type, manager, or cash limits",
            403
          );
        }
      }

      const prevBranchCode = existing.branchCode;
      const prevBranchName = existing.branchName;

      if (body.branchName !== undefined) {
        existing.branchName = String(body.branchName).trim();
      }
      if (body.phone !== undefined) {
        existing.phone = String(body.phone).trim();
      }
      if (body.email !== undefined) {
        existing.email = String(body.email).trim().toLowerCase();
      }
      if (body.workingHours !== undefined) {
        existing.workingHours = String(body.workingHours).trim();
      }
      if (body.openingDate !== undefined && body.openingDate) {
        existing.openingDate = new Date(body.openingDate);
      }

      if (body.address && typeof body.address === "object") {
        const addr = body.address;
        if (addr.line1 !== undefined) existing.address.line1 = String(addr.line1).trim();
        if (addr.city !== undefined) existing.address.city = String(addr.city).trim();
        if (addr.state !== undefined) existing.address.state = String(addr.state).trim();
        if (addr.pincode !== undefined) {
          existing.address.pincode = String(addr.pincode).trim();
        }
      }

      if (isSuperAdmin) {
        if (body.branchCode !== undefined) {
          existing.branchCode = String(body.branchCode).trim().toUpperCase();
        }
        if (body.ifscCode !== undefined) {
          existing.ifscCode = String(body.ifscCode).trim().toUpperCase();
        }
        if (body.micrCode !== undefined) {
          existing.micrCode = body.micrCode?.trim() || undefined;
        }
        if (body.branchType !== undefined) {
          existing.branchType = body.branchType;
        }
        if (body.isHeadOffice !== undefined) {
          const wantHO = Boolean(body.isHeadOffice);
          if (wantHO && !existing.isHeadOffice) {
            const otherHO = await Branch.findOne({
              isHeadOffice: true,
              _id: { $ne: existing._id },
            }).session(session);
            if (otherHO) {
              throw new LedgerError(
                `A Head Office branch (${otherHO.branchCode}) already exists`,
                400
              );
            }
          }
          existing.isHeadOffice = wantHO;
          if (wantHO) existing.branchType = "head_office";
        }
        if (body.manager !== undefined) {
          existing.manager = body.manager
            ? await resolveActiveManagerId(body.manager, session)
            : null;
        }
        if (body.cashLimit !== undefined || body.cashLimitPaise !== undefined) {
          const parsedLimit = parseCashLimitPaise(
            body.cashLimit,
            body.cashLimitPaise
          );
          if (parsedLimit !== undefined) {
            existing.cashLimitPaise = parsedLimit;
          }
        }
      }

      existing.updatedBy = user._id;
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

      if (existing.manager) {
        await syncAssignedManagerBranch({
          managerId: existing.manager,
          branchCode: existing.branchCode,
          branchName: existing.branchName,
          session,
        });
      }

      updatedBranch = await Branch.findById(existing._id)
        .populate(BRANCH_POPULATE)
        .session(session);
    });

    return updatedBranch;
  } catch (error) {
    rethrowBranchPersistenceError(error);
  } finally {
    await session.endSession();
  }
};

export const updateBranchStatusForUser = async ({ id, status, userId }) => {
  assertValidObjectId(id, "Invalid branch ID");

  if (!["active", "inactive", "closed"].includes(status)) {
    throw new LedgerError("Status must be active, inactive, or closed", 400);
  }

  const branch = await Branch.findById(id);
  if (!branch) {
    throw new LedgerError("Branch not found", 404);
  }

  if (branch.isHeadOffice && status === "closed") {
    throw new LedgerError("Head Office branch cannot be closed", 400);
  }

  if (status === "closed") {
    const activeEmployees = await Employee.countDocuments({
      branchCode: branch.branchCode,
      employmentStatus: "active",
    });
    if (activeEmployees > 0) {
      throw new LedgerError(
        `Cannot close branch while ${activeEmployees} active employee(s) are assigned`,
        400
      );
    }
  }

  branch.status = status;
  branch.updatedBy = userId;
  await branch.save();

  return Branch.findById(branch._id).populate(BRANCH_POPULATE);
};
