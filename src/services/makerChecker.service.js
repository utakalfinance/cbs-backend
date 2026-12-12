import mongoose from "mongoose";
import { getEffectiveSystemLimits } from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";

export const assertValidObjectId = (id, label = "Invalid ID") => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError(label, 400);
  }
};

export const assertValidReasonText = (
  reason,
  label,
  { enforceMaxLength = true } = {}
) => {
  if (typeof reason !== "string" || !reason.trim()) {
    throw new LedgerError(`${label} reason is required`, 400);
  }
  const trimmed = reason.trim();
  if (enforceMaxLength && trimmed.length > 500) {
    throw new LedgerError(`${label} reason cannot exceed 500 characters`, 400);
  }
  return trimmed.slice(0, 500);
};

export const getMakerCheckerPolicy = async (user, session = null) => {
  const isSuperAdmin = user?.role === "super_admin";
  const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
  return {
    isSuperAdmin,
    enforceMakerChecker: !isSuperAdmin && makerCheckerMandatory,
  };
};

export const handleServiceError = (
  res,
  error,
  { logLabel, fallbackMessage, useErrorMessage = false }
) => {
  if (error instanceof LedgerError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      ...(error.extra || {}),
    });
  }

  console.error(logLabel, error);
  return res.status(500).json({
    success: false,
    message: useErrorMessage ? error?.message || fallbackMessage : fallbackMessage,
  });
};
