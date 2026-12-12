import {
  closeFixedDepositForUser,
  createFixedDepositForUser,
  fetchFixedDepositById,
  listFixedDeposits,
  renewFixedDepositForUser,
} from "../services/fixedDeposit.service.js";
import { handleServiceError } from "../services/makerChecker.service.js";
import {
  closeRecurringDepositForUser,
  createRecurringDepositForUser,
  fetchRecurringDepositById,
  listRecurringDeposits,
  markMissedRDInstallmentsForUser,
  payRDInstallmentForUser,
} from "../services/recurringDeposit.service.js";

// ===================== FIXED DEPOSITS =====================

export const createFixedDeposit = async (req, res) => {
  try {
    const populated = await createFixedDepositForUser({
      body: req.body,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Fixed Deposit opened and posted to ledger",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create FD error:",
      fallbackMessage: "Failed to open Fixed Deposit",
    });
  }
};

export const getFixedDeposits = async (req, res) => {
  try {
    const { items, pagination } = await listFixedDeposits(req.query);

    return res.status(200).json({
      success: true,
      data: items,
      pagination,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get FDs error:",
      fallbackMessage: "Failed to fetch Fixed Deposits",
    });
  }
};

export const getFixedDepositById = async (req, res) => {
  try {
    const fd = await fetchFixedDepositById(req.params.id);
    return res.status(200).json({ success: true, data: fd });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get FD error:",
      fallbackMessage: "Failed to fetch FD",
    });
  }
};

export const closeFixedDeposit = async (req, res) => {
  try {
    const { closureNotes = "" } = req.body || {};
    const populated = await closeFixedDepositForUser({
      id: req.params.id,
      closureNotes,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: `Fixed Deposit ${populated.status === "matured" ? "matured" : "closed prematurely"} and settled`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Close FD error:",
      fallbackMessage: "Failed to close Fixed Deposit",
    });
  }
};

export const renewFixedDeposit = async (req, res) => {
  try {
    const populated = await renewFixedDepositForUser({
      id: req.params.id,
      body: req.body,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Fixed Deposit renewed successfully",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Renew FD error:",
      fallbackMessage: "Failed to renew Fixed Deposit",
    });
  }
};

// ===================== RECURRING DEPOSITS =====================

export const createRecurringDeposit = async (req, res) => {
  try {
    const populated = await createRecurringDepositForUser({
      body: req.body,
      userId: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "Recurring Deposit opened successfully",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create RD error:",
      fallbackMessage: "Failed to open Recurring Deposit",
    });
  }
};

export const getRecurringDeposits = async (req, res) => {
  try {
    const { items, pagination } = await listRecurringDeposits(req.query);

    return res.status(200).json({
      success: true,
      data: items,
      pagination,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get RDs error:",
      fallbackMessage: "Failed to fetch Recurring Deposits",
    });
  }
};

export const getRecurringDepositById = async (req, res) => {
  try {
    const rd = await fetchRecurringDepositById(req.params.id);
    return res.status(200).json({ success: true, data: rd });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get RD error:",
      fallbackMessage: "Failed to fetch RD",
    });
  }
};

export const payRDInstallment = async (req, res) => {
  try {
    const { rd, installmentNumber } = await payRDInstallmentForUser({
      id: req.params.id,
      installmentNumber: req.params.installmentNumber,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: `Installment #${installmentNumber} paid and posted to ledger`,
      data: rd,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Pay RD installment error:",
      fallbackMessage: "Failed to record RD installment",
    });
  }
};

export const markMissedRDInstallments = async (req, res) => {
  try {
    const { installmentNumber } = req.body || {};
    const { rd, updatedCount } = await markMissedRDInstallmentsForUser({
      id: req.params.id,
      installmentNumber,
    });

    return res.status(200).json({
      success: true,
      message: `Marked ${updatedCount} installment(s) as missed`,
      data: rd,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Mark missed RD error:",
      fallbackMessage: "Failed to update RD installments",
    });
  }
};

export const closeRecurringDeposit = async (req, res) => {
  try {
    const { closureNotes = "" } = req.body || {};
    const populated = await closeRecurringDepositForUser({
      id: req.params.id,
      closureNotes,
      userId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      message: `Recurring Deposit ${populated.status === "matured" ? "matured" : "closed"} and settled`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Close RD error:",
      fallbackMessage: "Failed to close Recurring Deposit",
    });
  }
};
