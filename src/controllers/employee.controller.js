import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import Employee from "../models/Employee.js";
import User from "../models/user.model.js";
import { LedgerError } from "../services/ledger.service.js";

const ALLOWED_ROLES = [
  "super_admin",
  "branch_manager",
  "cashier",
  "employee",
  "auditor",
];

const PRIVILEGED_ROLES = new Set(["super_admin", "branch_manager"]);

const EMPLOYEE_POPULATE = [
  { path: "user", select: "name email role status lastLogin branchCode" },
  { path: "createdBy", select: "name employeeId" },
  { path: "updatedBy", select: "name employeeId" },
];

const generateEmployeeId = () => {
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `EMP-${rnd}`;
};

const mapUserStatus = (employmentStatus) => {
  if (employmentStatus === "active") return "active";
  if (employmentStatus === "suspended") return "locked";
  return "inactive";
};

// REGISTER EMPLOYEE + LINKED USER ACCOUNT
export const createEmployee = async (req, res) => {
  const {
    employeeId,
    fullName,
    email,
    password,
    phone,
    designation,
    department = "operations",
    branchCode,
    branchName = "Main Branch",
    role = "employee",
    joiningDate,
    address,
    documents = [],
  } = req.body;

  if (!fullName?.trim() || !email?.trim() || !password || !phone?.trim() || !designation?.trim()) {
    return res.status(400).json({
      success: false,
      message: "Full name, email, password, phone, and designation are required",
    });
  }

  if (String(password).length < 6) {
    return res.status(400).json({
      success: false,
      message: "Password must be at least 6 characters",
    });
  }

  if (!ALLOWED_ROLES.includes(role)) {
    return res.status(400).json({ success: false, message: "Invalid role" });
  }

  const isSuperAdmin = req.user.role === "super_admin";
  if (!isSuperAdmin && PRIVILEGED_ROLES.has(role)) {
    return res.status(403).json({
      success: false,
      message: "Only Super Admin can create Super Admin or Branch Manager accounts",
    });
  }

  const resolvedBranchCode = (
    branchCode?.trim() ||
    req.user.branchCode ||
    "MAIN"
  ).toUpperCase();

  if (
    !isSuperAdmin &&
    req.user.branchCode &&
    resolvedBranchCode !== req.user.branchCode
  ) {
    return res.status(403).json({
      success: false,
      message: "You can only register employees for your assigned branch",
    });
  }

  const resolvedEmpId = (employeeId?.trim() || generateEmployeeId()).toUpperCase();
  const normalizedEmail = email.toLowerCase().trim();

  const sanitizedDocs = Array.isArray(documents)
    ? documents
        .filter((d) => d?.documentType?.trim() && d?.documentNumber?.trim())
        .map((d) => ({
          documentType: d.documentType.trim().slice(0, 60),
          documentNumber: d.documentNumber.trim().slice(0, 80),
          verified: Boolean(d.verified),
        }))
    : [];

  const session = await mongoose.startSession();

  try {
    let createdEmpId = null;

    await session.withTransaction(async () => {
      const existingUser = await User.findOne({
        $or: [{ email: normalizedEmail }, { employeeId: resolvedEmpId }],
      }).session(session);

      if (existingUser) {
        throw new LedgerError(
          "An account with this email or employee ID already exists",
          409
        );
      }

      const hashedPassword = await bcrypt.hash(password, 12);

      const [user] = await User.create(
        [
          {
            name: fullName.trim(),
            email: normalizedEmail,
            password: hashedPassword,
            employeeId: resolvedEmpId,
            branchCode: resolvedBranchCode,
            role,
            status: "active",
          },
        ],
        { session }
      );

      const [employee] = await Employee.create(
        [
          {
            user: user._id,
            employeeId: resolvedEmpId,
            fullName: fullName.trim(),
            email: normalizedEmail,
            phone: phone.trim(),
            designation: designation.trim(),
            department,
            branchCode: resolvedBranchCode,
            branchName: branchName?.trim() || "Main Branch",
            role,
            joiningDate: joiningDate ? new Date(joiningDate) : new Date(),
            employmentStatus: "active",
            address: address || {},
            documents: sanitizedDocs,
            createdBy: req.user._id,
          },
        ],
        { session }
      );

      createdEmpId = employee._id;
    });

    const populated = await Employee.findById(createdEmpId).populate(
      EMPLOYEE_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Employee registered successfully",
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
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Duplicate email or employee ID",
      });
    }
    console.error("Create employee error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to register employee",
    });
  } finally {
    await session.endSession();
  }
};

// GET EMPLOYEES
export const getEmployees = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const { department, role, employmentStatus, branchCode, search } = req.query;
    const filter = {};

    if (department) filter.department = department;
    if (role) filter.role = role;
    if (employmentStatus) filter.employmentStatus = employmentStatus;

    if (req.user.role === "branch_manager" && req.user.branchCode) {
      filter.branchCode = req.user.branchCode;
    } else if (branchCode?.trim()) {
      filter.branchCode = branchCode.trim().toUpperCase();
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      filter.$or = [
        { fullName: { $regex: escaped, $options: "i" } },
        { employeeId: { $regex: escaped, $options: "i" } },
        { email: { $regex: escaped, $options: "i" } },
        { phone: { $regex: escaped, $options: "i" } },
        { designation: { $regex: escaped, $options: "i" } },
      ];
    }

    const [employees, total] = await Promise.all([
      Employee.find(filter)
        .populate(EMPLOYEE_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Employee.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: employees,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get employees error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch employees",
    });
  }
};

// GET EMPLOYEE BY ID
export const getEmployeeById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid employee ID" });
    }
    const employee = await Employee.findById(req.params.id).populate(
      EMPLOYEE_POPULATE
    );
    if (!employee) {
      return res.status(404).json({ success: false, message: "Employee not found" });
    }

    if (
      req.user.role === "branch_manager" &&
      req.user.branchCode &&
      employee.branchCode !== req.user.branchCode
    ) {
      return res.status(403).json({
        success: false,
        message: "Access denied outside your assigned branch",
      });
    }

    return res.status(200).json({ success: true, data: employee });
  } catch (error) {
    console.error("Get employee error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch employee" });
  }
};

// UPDATE EMPLOYEE PROFILE & ROLE
export const updateEmployee = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid employee ID" });
  }

  const allowedFields = [
    "fullName",
    "phone",
    "designation",
    "department",
    "branchCode",
    "branchName",
    "role",
    "address",
    "documents",
  ];

  const updates = {};
  for (const field of allowedFields) {
    if (Object.hasOwn(req.body, field)) {
      updates[field] = req.body[field];
    }
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({
      success: false,
      message: "No valid fields provided for update",
    });
  }

  const isSuperAdmin = req.user.role === "super_admin";
  if (updates.role) {
    if (!ALLOWED_ROLES.includes(updates.role)) {
      return res.status(400).json({ success: false, message: "Invalid role" });
    }
    if (!isSuperAdmin && PRIVILEGED_ROLES.has(updates.role)) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can assign Super Admin or Branch Manager roles",
      });
    }
  }

  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const existing = await Employee.findById(id).session(session);
      if (!existing) {
        throw new LedgerError("Employee not found", 404);
      }

      if (!isSuperAdmin && PRIVILEGED_ROLES.has(existing.role)) {
        throw new LedgerError(
          "Only Super Admin can modify Super Admin or Branch Manager records",
          403
        );
      }

      if (
        !isSuperAdmin &&
        req.user.branchCode &&
        existing.branchCode !== req.user.branchCode
      ) {
        throw new LedgerError(
          "You cannot modify employees outside your assigned branch",
          403
        );
      }

      if (updates.branchCode) {
        updates.branchCode = String(updates.branchCode).trim().toUpperCase();
        if (
          !isSuperAdmin &&
          req.user.branchCode &&
          updates.branchCode !== req.user.branchCode
        ) {
          throw new LedgerError(
            "You cannot transfer employees outside your assigned branch",
            403
          );
        }
      }

      updates.updatedBy = req.user._id;
      const updatedEmp = await Employee.findByIdAndUpdate(
        id,
        { $set: updates },
        { new: true, runValidators: true, session }
      );

      const userSync = {};
      if (updates.fullName) userSync.name = updatedEmp.fullName;
      if (updates.role) userSync.role = updatedEmp.role;
      if (updates.branchCode) userSync.branchCode = updatedEmp.branchCode;

      if (Object.keys(userSync).length > 0) {
        await User.findByIdAndUpdate(
          existing.user,
          { $set: userSync },
          { session }
        );
      }
    });

    const populated = await Employee.findById(id).populate(EMPLOYEE_POPULATE);
    return res.status(200).json({
      success: true,
      message: "Employee updated successfully",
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
    console.error("Update employee error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update employee",
    });
  } finally {
    await session.endSession();
  }
};

// ACTIVATE / DEACTIVATE / SUSPEND EMPLOYEE (SYNCS USER STATUS)
export const updateEmployeeStatus = async (req, res) => {
  const { id } = req.params;
  const { employmentStatus } = req.body;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid employee ID" });
  }

  if (!["active", "on_leave", "suspended", "inactive"].includes(employmentStatus)) {
    return res.status(400).json({
      success: false,
      message: "Invalid employment status",
    });
  }

  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const existing = await Employee.findById(id).session(session);
      if (!existing) {
        throw new LedgerError("Employee not found", 404);
      }

      if (existing.user.toString() === req.user._id.toString()) {
        throw new LedgerError("You cannot change your own employment status", 400);
      }

      const isSuperAdmin = req.user.role === "super_admin";
      if (!isSuperAdmin && PRIVILEGED_ROLES.has(existing.role)) {
        throw new LedgerError(
          "Only Super Admin can change status of Super Admin or Branch Manager",
          403
        );
      }

      if (
        !isSuperAdmin &&
        req.user.branchCode &&
        existing.branchCode !== req.user.branchCode
      ) {
        throw new LedgerError(
          "You cannot manage employees outside your assigned branch",
          403
        );
      }

      existing.employmentStatus = employmentStatus;
      existing.updatedBy = req.user._id;
      await existing.save({ session });

      await User.findByIdAndUpdate(
        existing.user,
        { $set: { status: mapUserStatus(employmentStatus) } },
        { session }
      );
    });

    const populated = await Employee.findById(id).populate(EMPLOYEE_POPULATE);
    return res.status(200).json({
      success: true,
      message: `Employee status updated to ${employmentStatus}`,
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Update employee status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update employee status",
    });
  } finally {
    await session.endSession();
  }
};
