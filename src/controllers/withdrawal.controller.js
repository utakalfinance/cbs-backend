import { handleServiceError } from "../services/makerChecker.service.js";
import {
  createWithdrawalRequest,
  fetchWithdrawalByIdForUser,
  listWithdrawalsForUser,
} from "../services/withdrawalCore.service.js";
import {
  approveWithdrawalRequest,
  approveWithdrawalReversalRequest,
  cancelWithdrawalRequest,
  rejectWithdrawalRequest,
  rejectWithdrawalReversalRequest,
  requestWithdrawalReversal,
} from "../services/withdrawalLifecycle.service.js";

// CREATE WITHDRAWAL REQUEST
export const createWithdrawal = async (req, res) => {
  try {
    const result = await createWithdrawalRequest({
      body: req.body,
      idempotencyKeyHeader: req.get("Idempotency-Key"),
      user: req.user,
    });

    return res.status(result.statusCode).json({
      success: true,
      ...(result.idempotentReplay ? { idempotentReplay: true } : {}),
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create withdrawal error:",
      fallbackMessage: "Failed to create withdrawal request",
    });
  }
};

// GET ALL WITHDRAWALS
export const getWithdrawals = async (req, res) => {
  try {
    const result = await listWithdrawalsForUser({
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get withdrawals error:",
      fallbackMessage: "Failed to fetch withdrawals",
    });
  }
};

// GET WITHDRAWAL BY ID
export const getWithdrawalById = async (req, res) => {
  try {
    const data = await fetchWithdrawalByIdForUser({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get withdrawal details error:",
      fallbackMessage: "Failed to fetch withdrawal details",
    });
  }
};

// APPROVE WITHDRAWAL (ATOMIC LIMIT + BALANCE CHECK + LEDGER POSTING)
export const approveWithdrawal = async (req, res) => {
  try {
    const data = await approveWithdrawalRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal approved and posted to ledger",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Approve withdrawal error:",
      fallbackMessage: "Failed to approve withdrawal",
    });
  }
};

// REJECT WITHDRAWAL
export const rejectWithdrawal = async (req, res) => {
  try {
    const data = await rejectWithdrawalRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal rejected successfully",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Reject withdrawal error:",
      fallbackMessage: "Failed to reject withdrawal",
    });
  }
};

// CANCEL PENDING WITHDRAWAL (BY MAKER)
export const cancelWithdrawal = async (req, res) => {
  try {
    const data = await cancelWithdrawalRequest({
      id: req.params.id,
      cancellationReason: req.body?.cancellationReason ?? "Cancelled by initiator",
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal cancelled successfully",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Cancel withdrawal error:",
      fallbackMessage: "Failed to cancel withdrawal",
    });
  }
};

// REQUEST WITHDRAWAL REVERSAL (MAKER-CHECKER STEP 1)
export const reverseWithdrawal = async (req, res) => {
  try {
    const data = await requestWithdrawalReversal({
      id: req.params.id,
      reversalReason: req.body?.reversalReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Reversal request submitted for checker approval",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Request withdrawal reversal error:",
      fallbackMessage: "Failed to submit withdrawal reversal request",
    });
  }
};

// APPROVE WITHDRAWAL REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-CREDIT)
export const approveWithdrawalReversal = async (req, res) => {
  try {
    const data = await approveWithdrawalReversalRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal reversal approved and credited back to ledger",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Approve withdrawal reversal error:",
      fallbackMessage: "Failed to approve withdrawal reversal",
    });
  }
};

// REJECT WITHDRAWAL REVERSAL REQUEST
export const rejectWithdrawalReversal = async (req, res) => {
  try {
    const data = await rejectWithdrawalReversalRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Withdrawal reversal request rejected",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Reject withdrawal reversal error:",
      fallbackMessage: "Failed to reject withdrawal reversal",
    });
  }
};
