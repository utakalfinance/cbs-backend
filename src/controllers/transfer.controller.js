import { handleTransferError } from "../services/transferHelpers.service.js";
import {
  createTransferRequest,
  fetchTransferByIdForUser,
  listTransfersForUser,
} from "../services/transferCore.service.js";
import {
  approveTransferRequest,
  approveTransferReversalRequest,
  cancelTransferRequest,
  rejectTransferRequest,
  rejectTransferReversalRequest,
  requestTransferReversal,
  returnExternalTransferRequest,
  settleExternalTransferRequest,
} from "../services/transferLifecycle.service.js";

// CREATE TRANSFER REQUEST
export const createTransfer = async (req, res) => {
  try {
    const result = await createTransferRequest({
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
    return handleTransferError(res, error, {
      logLabel: "Create transfer error:",
      fallbackMessage: "Failed to create transfer request",
    });
  }
};

// GET ALL TRANSFERS
export const getTransfers = async (req, res) => {
  try {
    const result = await listTransfersForUser({
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Get transfers error:",
      fallbackMessage: "Failed to fetch transfers",
    });
  }
};

// GET TRANSFER BY ID
export const getTransferById = async (req, res) => {
  try {
    const data = await fetchTransferByIdForUser({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Get transfer details error:",
      fallbackMessage: "Failed to fetch transfer details",
    });
  }
};

// APPROVE TRANSFER (ATOMIC POSTING + FAILURE RECORDING ON ROLLBACK)
export const approveTransfer = async (req, res) => {
  try {
    const data = await approveTransferRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Transfer approved and posted to ledger",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Approve transfer error:",
      fallbackMessage: "Failed to approve transfer",
    });
  }
};

// REJECT TRANSFER
export const rejectTransfer = async (req, res) => {
  try {
    const data = await rejectTransferRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Transfer rejected successfully",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Reject transfer error:",
      fallbackMessage: "Failed to reject transfer",
    });
  }
};

// CANCEL PENDING TRANSFER (BY MAKER)
export const cancelTransfer = async (req, res) => {
  try {
    const data = await cancelTransferRequest({
      id: req.params.id,
      cancellationReason: req.body?.cancellationReason ?? "Cancelled by initiator",
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Transfer cancelled successfully",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Cancel transfer error:",
      fallbackMessage: "Failed to cancel transfer",
    });
  }
};

// REQUEST TRANSFER REVERSAL (MAKER-CHECKER STEP 1)
export const reverseTransfer = async (req, res) => {
  try {
    const data = await requestTransferReversal({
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
    return handleTransferError(res, error, {
      logLabel: "Request transfer reversal error:",
      fallbackMessage: "Failed to submit transfer reversal request",
    });
  }
};

// APPROVE TRANSFER REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-POSTING)
export const approveTransferReversal = async (req, res) => {
  try {
    const data = await approveTransferReversalRequest({
      id: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Transfer reversal approved and refunded to ledger",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Approve transfer reversal error:",
      fallbackMessage: "Failed to approve transfer reversal",
    });
  }
};

// REJECT TRANSFER REVERSAL REQUEST
export const rejectTransferReversal = async (req, res) => {
  try {
    const data = await rejectTransferReversalRequest({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Transfer reversal request rejected",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Reject transfer reversal error:",
      fallbackMessage: "Failed to reject transfer reversal",
    });
  }
};

// SETTLE EXTERNAL RAIL TRANSFER (2004 -> 1002)
export const settleExternalTransfer = async (req, res) => {
  try {
    const data = await settleExternalTransferRequest({
      id: req.params.id,
      rawUtr: req.body?.utrNumber,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "External payment settled against Bank Settlement Account",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Settle transfer error:",
      fallbackMessage: "Failed to settle transfer",
    });
  }
};

// RETURN / FAIL EXTERNAL RAIL TRANSFER (REFUND TO CUSTOMER FROM 2004/1002)
export const returnExternalTransfer = async (req, res) => {
  try {
    const data = await returnExternalTransferRequest({
      id: req.params.id,
      returnReason: req.body?.returnReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "External payment returned and refunded to customer account",
      data,
    });
  } catch (error) {
    return handleTransferError(res, error, {
      logLabel: "Return transfer error:",
      fallbackMessage: "Failed to process returned transfer",
    });
  }
};
