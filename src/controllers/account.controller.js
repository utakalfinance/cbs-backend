import { handleAccountError } from "../services/accountValidation.service.js";
import {
  getAccountBalanceForUser,
  getAccountDetailsForUser,
  getAccountStatementForUser,
  listAccountsForUser,
} from "../services/accountQuery.service.js";
import { createAccountApplication } from "../services/accountCreation.service.js";
import {
  changeAccountNominee,
  changeAccountStatus,
  decidePendingAccount,
  executeDormancyScan,
  reactivateDormantAccount,
  settleAndCloseAccount,
  updateLienOnAccount,
} from "../services/accountLifecycle.service.js";

// CREATE ACCOUNT
export const createAccount = async (req, res) => {
  try {
    const result = await createAccountApplication({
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
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey) {
      return res.status(409).json({
        success: false,
        message: "Duplicate account submission detected. Please refresh and check.",
      });
    }

    if (error?.code === 11000 && error?.keyPattern?.customer) {
      return res.status(409).json({
        success: false,
        message:
          "This customer already has a pending application for this account type.",
      });
    }

    return handleAccountError(res, error, {
      logLabel: "Create account error:",
      fallbackMessage: "Failed to create account.",
    });
  }
};

// GET ALL ACCOUNTS
export const getAccounts = async (req, res) => {
  try {
    const result = await listAccountsForUser({
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Get accounts error:",
      fallbackMessage: "Failed to load accounts.",
    });
  }
};

// GET ACCOUNT BY ID
export const getAccountById = async (req, res) => {
  try {
    const data = await getAccountDetailsForUser({
      accountId: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Get account by ID error:",
      fallbackMessage: "Failed to load account.",
    });
  }
};

// GET ACCOUNT BALANCE
export const getAccountBalance = async (req, res) => {
  try {
    const data = await getAccountBalanceForUser({
      accountId: req.params.id,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Get account balance error:",
      fallbackMessage: "Failed to load account balance.",
    });
  }
};

// APPROVE PENDING ACCOUNT APPLICATION
export const approveAccount = async (req, res) => {
  try {
    const result = await decidePendingAccount({
      accountId: req.params.id,
      decision: "active",
      reason: req.body?.reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Approve account error:",
      fallbackMessage: "Failed to approve account.",
    });
  }
};

// REJECT PENDING ACCOUNT APPLICATION
export const rejectAccount = async (req, res) => {
  try {
    const result = await decidePendingAccount({
      accountId: req.params.id,
      decision: "rejected",
      reason: req.body?.reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Reject account error:",
      fallbackMessage: "Failed to reject account.",
    });
  }
};

// UPDATE ACCOUNT STATUS (FREEZE / UNFREEZE / CLOSE — OR PENDING APPROVAL)
export const updateAccountStatus = async (req, res) => {
  try {
    const { status, reason = "", freezeType = "total_freeze" } = req.body;
    const result = await changeAccountStatus({
      accountId: req.params.id,
      status,
      reason,
      freezeType,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Update account status error:",
      fallbackMessage: "Failed to update account status.",
    });
  }
};

// PLACE OR RELEASE LIEN / EARMARK HOLD ON ACCOUNT
export const updateAccountLien = async (req, res) => {
  try {
    const { lienAmount, lienAmountPaise, reason = "" } = req.body;
    const result = await updateLienOnAccount({
      accountId: req.params.id,
      lienAmount,
      lienAmountPaise,
      reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Update account lien error:",
      fallbackMessage: "Failed to update account lien.",
    });
  }
};

// REACTIVATE INACTIVE OR DORMANT ACCOUNT (REQUIRES VERIFIED KYC)
export const reactivateAccount = async (req, res) => {
  try {
    const result = await reactivateDormantAccount({
      accountId: req.params.id,
      reason: req.body?.reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Reactivate account error:",
      fallbackMessage: "Failed to reactivate account.",
    });
  }
};

// SCAN & MARK INACTIVE (12M+) / DORMANT (24M+) ACCOUNTS
export const runDormancyScan = async (req, res) => {
  try {
    const result = await executeDormancyScan({ user: req.user });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Dormancy scan error:",
      fallbackMessage: "Failed to run dormancy scan.",
    });
  }
};

// SETTLE REMAINING BALANCE (BYPASSING MIN BALANCE) AND CLOSE ACCOUNT ATOMICALLY
export const closeAndSettleAccount = async (req, res) => {
  try {
    const { settlementMode = "cash", targetAccountId, reason = "" } = req.body;
    const result = await settleAndCloseAccount({
      accountId: req.params.id,
      settlementMode,
      targetAccountId,
      reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Close and settle account error:",
      fallbackMessage: "Failed to settle and close account.",
    });
  }
};

// UPDATE NOMINEE DETAILS OR OPT-OUT DECLARATION
export const updateAccountNominee = async (req, res) => {
  try {
    const { nominee, nomineeOptOut = false, reason = "" } = req.body;
    const result = await changeAccountNominee({
      accountId: req.params.id,
      nominee,
      nomineeOptOut,
      reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Update nominee error:",
      fallbackMessage: "Failed to update nominee details.",
      validationFallback: "Nominee validation failed.",
    });
  }
};

// STAFF ACCOUNT STATEMENT / PASSBOOK WITH RUNNING BALANCE
export const getAccountStatement = async (req, res) => {
  try {
    const data = await getAccountStatementForUser({
      accountId: req.params.id,
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleAccountError(res, error, {
      logLabel: "Get account statement error:",
      fallbackMessage: "Failed to load account statement.",
    });
  }
};
