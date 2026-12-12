import {
  createBranchForUser,
  fetchBranchDetails,
  listBranchesWithStaffStats,
  updateBranchForUser,
  updateBranchStatusForUser,
} from "../services/branch.service.js";
import { handleServiceError } from "../services/makerChecker.service.js";

// CREATE BRANCH (Super Admin)
export const createBranch = async (req, res) => {
  try {
    const populated = await createBranchForUser({
      body: req.body,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Branch created successfully",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create branch error:",
      fallbackMessage: "Failed to create branch",
    });
  }
};

// LIST BRANCHES WITH SEARCH, FILTERS & STAFF COUNTS
export const getBranches = async (req, res) => {
  try {
    const result = await listBranchesWithStaffStats(req.query);
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get branches error:",
      fallbackMessage: "Failed to fetch branches",
    });
  }
};

// GET SINGLE BRANCH DETAILS + STAFF ROSTER SUMMARY
export const getBranchById = async (req, res) => {
  try {
    const data = await fetchBranchDetails(req.params.id);
    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get branch details error:",
      fallbackMessage: "Failed to load branch details",
    });
  }
};

// UPDATE BRANCH
export const updateBranch = async (req, res) => {
  try {
    const updatedBranch = await updateBranchForUser({
      id: req.params.id,
      body: req.body,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Branch updated successfully",
      data: updatedBranch,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update branch error:",
      fallbackMessage: "Failed to update branch",
    });
  }
};

// UPDATE BRANCH STATUS (Super Admin)
export const updateBranchStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const populated = await updateBranchStatusForUser({
      id: req.params.id,
      status,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: `Branch status updated to ${status}`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Update branch status error:",
      fallbackMessage: "Failed to update branch status",
    });
  }
};
