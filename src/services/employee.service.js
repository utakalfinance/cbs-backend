import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import Employee from "../models/Employee.js";
import User from "../models/user.model.js";
import { LedgerError } from "../utils/LedgerError.js";
import { sendStaffWelcomeEmail } from "../utils/emailService.js";
import { assertValidObjectId } from "./makerChecker.service.js";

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

const assertCanManageExistingEmployee = ({
  actor,
  existing,
  privilegedMessage,
  branchMessage,
}) => {
  const isSuperAdmin = actor.role === "super_admin";
  if (!isSuperAdmin && PRIVILEGED_ROLES.has(existing.role)) {
    throw new LedgerError(privilegedMessage, 403);
  }

  if (!isSuperAdmin && actor.branchCode && existing.branchCode !== actor.branchCode) {
    throw new LedgerError(branchMessage, 403);
  }
};

const rethrowEmployeePersistenceError = (error, { duplicateAs409 = false } = {}) => {
  if (error?.name === "ValidationError") {
    const firstMsg = Object.values(error.errors)[0]?.message;
    throw new LedgerError(firstMsg || "Validation failed", 400);
  }
  if (duplicateAs409 && error?.code === 11000) {
    throw new LedgerError("Duplicate email or employee ID", 409);
  }
  throw error;
};

export const createEmployeeForUser = async ({ body, actor }) => {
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
  } = body;

  if (
    !fullName?.trim() ||
    !email?.trim() ||
    !password ||
    !phone?.trim() ||
    !designation?.trim()
  ) {
    throw new LedgerError(
      "Full name, email, password, phone, and designation are required",
      400
    );
  }

  if (String(password).length < 6) {
    throw new LedgerError("Password must be at least 6 characters", 400);
  }

  if (!ALLOWED_ROLES.includes(role)) {
    throw new LedgerError("Invalid role", 400);
  }

  const isSuperAdmin = actor.role === "super_admin";
  if (!isSuperAdmin && PRIVILEGED_ROLES.has(role)) {
    throw new LedgerError(
      "Only Super Admin can create Super Admin or Branch Manager accounts",
      403
    );
  }

  const resolvedBranchCode = (
    branchCode?.trim() ||
    actor.branchCode ||
    "MAIN"
  ).toUpperCase();

  if (!isSuperAdmin && actor.branchCode && resolvedBranchCode !== actor.branchCode) {
    throw new LedgerError(
      "You can only register employees for your assigned branch",
      403
    );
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
            mustChangePassword: true,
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
            createdBy: actor._id,
          },
        ],
        { session }
      );

      createdEmpId = employee._id;
    });

    const populated = await Employee.findById(createdEmpId).populate(EMPLOYEE_POPULATE);

    const emailNotification = await sendStaffWelcomeEmail({
      to: normalizedEmail,
      fullName: fullName.trim(),
      employeeId: resolvedEmpId,
      role,
      branchCode: resolvedBranchCode,
      branchName: branchName?.trim() || "Main Branch",
      designation: designation.trim(),
      temporaryPassword: String(password),
    });

    console.log(
      `[staff-welcome] emp=${resolvedEmpId} to=${normalizedEmail} delivered=${Boolean(emailNotification?.delivered)} mode=${emailNotification?.mode || "unknown"}`
    );

    return { employee: populated, emailNotification };
  } catch (error) {
    rethrowEmployeePersistenceError(error, { duplicateAs409: true });
  } finally {
    await session.endSession();
  }
};

export const listEmployeesForUser = async ({ actor, query }) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));
  const { department, role, employmentStatus, branchCode, search } = query;
  const filter = {};

  if (department) filter.department = department;
  if (role) filter.role = role;
  if (employmentStatus) filter.employmentStatus = employmentStatus;

  if (actor.role === "branch_manager" && actor.branchCode) {
    filter.branchCode = actor.branchCode;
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

  return {
    data: employees,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const fetchEmployeeByIdForUser = async ({ id, actor }) => {
  assertValidObjectId(id, "Invalid employee ID");

  const employee = await Employee.findById(id).populate(EMPLOYEE_POPULATE);
  if (!employee) {
    throw new LedgerError("Employee not found", 404);
  }

  if (
    actor.role === "branch_manager" &&
    actor.branchCode &&
    employee.branchCode !== actor.branchCode
  ) {
    throw new LedgerError("Access denied outside your assigned branch", 403);
  }

  return employee;
};

export const updateEmployeeForUser = async ({ id, body, actor }) => {
  assertValidObjectId(id, "Invalid employee ID");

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
    if (Object.hasOwn(body, field)) {
      updates[field] = body[field];
    }
  }

  if (Object.keys(updates).length === 0) {
    throw new LedgerError("No valid fields provided for update", 400);
  }

  const isSuperAdmin = actor.role === "super_admin";
  if (updates.role) {
    if (!ALLOWED_ROLES.includes(updates.role)) {
      throw new LedgerError("Invalid role", 400);
    }
    if (!isSuperAdmin && PRIVILEGED_ROLES.has(updates.role)) {
      throw new LedgerError(
        "Only Super Admin can assign Super Admin or Branch Manager roles",
        403
      );
    }
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const existing = await Employee.findById(id).session(session);
      if (!existing) {
        throw new LedgerError("Employee not found", 404);
      }

      assertCanManageExistingEmployee({
        actor,
        existing,
        privilegedMessage:
          "Only Super Admin can modify Super Admin or Branch Manager records",
        branchMessage: "You cannot modify employees outside your assigned branch",
      });

      if (updates.branchCode) {
        updates.branchCode = String(updates.branchCode).trim().toUpperCase();
        if (
          !isSuperAdmin &&
          actor.branchCode &&
          updates.branchCode !== actor.branchCode
        ) {
          throw new LedgerError(
            "You cannot transfer employees outside your assigned branch",
            403
          );
        }
      }

      updates.updatedBy = actor._id;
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

    return Employee.findById(id).populate(EMPLOYEE_POPULATE);
  } catch (error) {
    rethrowEmployeePersistenceError(error);
  } finally {
    await session.endSession();
  }
};

export const updateEmployeeStatusForUser = async ({
  id,
  employmentStatus,
  actor,
}) => {
  assertValidObjectId(id, "Invalid employee ID");

  if (
    !["active", "on_leave", "suspended", "inactive"].includes(employmentStatus)
  ) {
    throw new LedgerError("Invalid employment status", 400);
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const existing = await Employee.findById(id).session(session);
      if (!existing) {
        throw new LedgerError("Employee not found", 404);
      }

      if (existing.user.toString() === actor._id.toString()) {
        throw new LedgerError(
          "You cannot change your own employment status",
          400
        );
      }

      assertCanManageExistingEmployee({
        actor,
        existing,
        privilegedMessage:
          "Only Super Admin can change status of Super Admin or Branch Manager",
        branchMessage: "You cannot manage employees outside your assigned branch",
      });

      existing.employmentStatus = employmentStatus;
      existing.updatedBy = actor._id;
      await existing.save({ session });

      await User.findByIdAndUpdate(
        existing.user,
        { $set: { status: mapUserStatus(employmentStatus) } },
        { session }
      );
    });

    return Employee.findById(id).populate(EMPLOYEE_POPULATE);
  } finally {
    await session.endSession();
  }
};
