import { handleServiceError } from "../services/makerChecker.service.js";
import {
  exportTransactionsCsvForUser,
  fetchTransactionByIdForUser,
  listTransactionsForUser,
} from "../services/transaction.service.js";

// GET ALL TRANSACTIONS (READ-ONLY MASTER LEDGER LOG, BRANCH-SCOPED)
export const getTransactions = async (req, res) => {
  try {
    const result = await listTransactionsForUser({
      user: req.user,
      query: req.query,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get transactions error:",
      fallbackMessage: "Failed to fetch transactions",
    });
  }
};

// EXPORT TRANSACTIONS CSV (BRANCH-SCOPED)
export const exportTransactionsCsv = async (req, res) => {
  try {
    const csv = await exportTransactionsCsvForUser({
      user: req.user,
      query: req.query,
    });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="master-transaction-log-${new Date().toISOString().slice(0, 10)}.csv"`
    );
    return res.status(200).send(csv);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Export transactions CSV error:",
      fallbackMessage: "Failed to export transactions CSV",
    });
  }
};

// GET TRANSACTION BY ID (BRANCH-SCOPED, WITH SUB-LEDGER & GL JOURNAL LEGS)
export const getTransactionById = async (req, res) => {
  try {
    const payload = await fetchTransactionByIdForUser({
      user: req.user,
      id: req.params.id,
    });

    return res.status(200).json({
      success: true,
      data: payload,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get transaction details error:",
      fallbackMessage: "Failed to fetch transaction details",
    });
  }
};
