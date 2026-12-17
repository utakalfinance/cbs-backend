import {
  createEmployeeForUser,
  fetchEmployeeByIdForUser,
  listEmployeesForUser,
  updateEmployeeForUser,
  updateEmployeeStatusForUser,
} from "../services/employee.service.js";
import { handleServiceError } from "../services/makerChecker.service.js";

// REGISTER EMPLOYEE + LINKED USER ACCOUNT
export const createEmployee = async (req, res) => {
  try {
    const { employee, emailNotification } = await createEmployeeForUser({
      body: req.body,
      actor: req.user,
    });

    const delivered = Boolean(emailNotification?.delivered);
    return res.status(201).json({
      success: true,
      message: delivered
        ? `Employee registered and welcome credentials sent to ${employee.email}`
        : "Employee registered successfully (welcome email could not be delivered — share credentials securely)",
      data: employee,
      emailSent: delivered,
      emailNotification,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create employee error:",
      fallbackMessage: "Failed to register employee",
    });
  }
};

// GET EMPLOYEES
export const getEmployees = async (req, res) => {
  try {
    const result = await listEmployeesForUser({
      actor: req.user,
      query: req.query,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get employees error:",
      fallbackMessage: "Failed to fetch employees",
    });
  }
};

// GET EMPLOYEE BY ID
export const getEmployeeById = async (req, res) => {
  try {
    const employee = await fetchEmployeeByIdForUser({
      id: req.params.id,
      actor: req.user,
    });

    return res.status(200).json({ success: true, data: employee });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get employee error:",
      fallbackMessage: "Failed to fetch employee",
    });
  }
};

// UPDATE EMPLOYEE PROFILE & ROLE
export const updateEmployee = async (req, res) => {
  try {
    const populated = await updateEmployeeForUser({
      id: req.params.id,
      body: req.body,
      actor: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Employee updated successfully",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update employee error:",
      fallbackMessage: "Failed to update employee",
    });
  }
};

// ACTIVATE / DEACTIVATE / SUSPEND EMPLOYEE (SYNCS USER STATUS)
export const updateEmployeeStatus = async (req, res) => {
  try {
    const { employmentStatus } = req.body;
    const populated = await updateEmployeeStatusForUser({
      id: req.params.id,
      employmentStatus,
      actor: req.user,
    });

    return res.status(200).json({
      success: true,
      message: `Employee status updated to ${employmentStatus}`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update employee status error:",
      fallbackMessage: "Failed to update employee status",
    });
  }
};
