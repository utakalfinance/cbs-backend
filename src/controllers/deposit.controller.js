import { handleServiceError } from "../services/makerChecker.service.js";
import {
  createDepositRequest,
  fetchDepositByIdForUser,
  listDepositsForUser,
} from "../services/depositCore.service.js";
import {
  approveDepositRequest,
  approveDepositReversalRequest,
  bounceChequeDepositRequest,
  clearChequeDepositRequest,
  rejectDepositRequest,
  rejectDepositReversalRequest,
  requestDepositReversal,
} from "../services/depositLifecycle.service.js";

// CREATE DEPOSIT REQUEST
export const createDeposit = async (req, res) => {
  try {
    const result = await createDepositRequest({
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
      logLabel: "Create deposit error:",
      fallbackMessage: "Failed to create deposit request",
    });
  }
};

// GET ALL DEPOSITS
export const getDeposits = async (req, res) => {
  try {
    const result = await listDepositsForUser({
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get deposits error:",
      fallbackMessage: "Failed to fetch deposits",
    });
  }
};

// GET DEPOSIT BY ID
export const getDepositById = async (req, res) => {
  try {
    const data = await fetchDepositByIdForUser({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get deposit details error:",
      fallbackMessage: "Failed to fetch deposit details",
    });
  }
};

// APPROVE DEPOSIT (ATOMIC LEDGER POSTING + RECEIPT)
export const approveDeposit = async (req, res) => {
  try {
    const data = await approveDepositRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Deposit approved and posted to ledger",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Approve deposit error:",
      fallbackMessage: "Failed to approve deposit",
    });
  }
};

// REJECT DEPOSIT
export const rejectDeposit = async (req, res) => {
  try {
    const data = await rejectDepositRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Deposit rejected successfully",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Reject deposit error:",
      fallbackMessage: "Failed to reject deposit",
    });
  }
};

// REQUEST DEPOSIT REVERSAL (MAKER-CHECKER STEP 1)
export const reverseDeposit = async (req, res) => {
  try {
    const data = await requestDepositReversal({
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
      logLabel: "Request deposit reversal error:",
      fallbackMessage: "Failed to submit deposit reversal request",
    });
  }
};

// APPROVE DEPOSIT REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-POSTING)
export const approveDepositReversal = async (req, res) => {
  try {
    const data = await approveDepositReversalRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Deposit reversal approved and contra-posted to ledger",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Approve deposit reversal error:",
      fallbackMessage: "Failed to approve deposit reversal",
    });
  }
};

// REJECT DEPOSIT REVERSAL REQUEST
export const rejectDepositReversal = async (req, res) => {
  try {
    const data = await rejectDepositReversalRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Deposit reversal request rejected",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Reject deposit reversal error:",
      fallbackMessage: "Failed to reject deposit reversal",
    });
  }
};

// CLEAR CHEQUE DEPOSIT (SETTLE 1004 -> 1002 & RELEASE UNCLEARED HOLD)
export const clearChequeDeposit = async (req, res) => {
  try {
    const data = await clearChequeDepositRequest({
      id: req.params.id,
      rawClearingRef: req.body?.clearingReference,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Cheque cleared and funds released to available balance",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Clear cheque deposit error:",
      fallbackMessage: "Failed to clear cheque deposit",
    });
  }
};

// BOUNCE / DISHONOUR CHEQUE DEPOSIT (CONTRA-POST 1004 & OPTIONAL BOUNCE FEE -> 4001)
export const bounceChequeDeposit = async (req, res) => {
  try {
    const { bounceReason, bounceCharge } = req.body || {};
    const { bounceChargePaise, data } = await bounceChequeDepositRequest({
      id: req.params.id,
      bounceReason,
      bounceCharge,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message:
        bounceChargePaise > 0
          ? "Cheque marked bounced, uncleared credit reversed, and bounce fee posted"
          : "Cheque marked bounced and uncleared credit reversed",
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Bounce cheque deposit error:",
      fallbackMessage: "Failed to process bounced cheque",
    });
  }
};
