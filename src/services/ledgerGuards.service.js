import { LedgerError } from "../utils/LedgerError.js";
import { paiseToRupees } from "../utils/money.js";
import { getAccountBalanceBreakdownPaise } from "./ledgerBalance.service.js";

const formatInr = (paise = 0) =>
  `₹${paiseToRupees(Math.max(0, paise)).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

/**
 * Verifies whether an account permits a credit or debit operation given its status and freezeType.
 */
export const assertAccountAllowsOperation = (account, direction = "debit") => {
  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  const status = account.status;
  if (status === "active" || status === "inactive") {
    return;
  }

  if (status === "dormant") {
    if (direction === "credit") {
      return;
    }
    throw new LedgerError(
      "Account is dormant/inoperative. Please reactivate with KYC verification before debiting.",
      400
    );
  }

  if (status === "frozen") {
    const freezeType = account.freezeType || "total_freeze";
    if (freezeType === "debit_freeze") {
      if (direction === "credit") return;
      throw new LedgerError(
        "Account is under Debit Freeze (Post No Debits).",
        400
      );
    }
    if (freezeType === "credit_freeze") {
      if (direction === "debit") return;
      throw new LedgerError(
        "Account is under Credit Freeze (Post No Credits).",
        400
      );
    }
    throw new LedgerError(
      "Account is under Total Freeze. Transactions are blocked.",
      400
    );
  }

  throw new LedgerError(
    `Transactions are not allowed on ${status} accounts`,
    400
  );
};

/**
 * Ensures an account has sufficient withdrawable balance after pending holds, liens, and minimum balance.
 */
export const assertSufficientWithdrawableBalance = async ({
  account,
  amountPaise,
  skipMinBalance = false,
  excludeWithdrawalId = null,
  excludeTransferId = null,
  excludeTransactionId = null,
  session = null,
}) => {
  const breakdown = await getAccountBalanceBreakdownPaise(account, {
    excludeWithdrawalId,
    excludeTransferId,
    excludeTransactionId,
    session,
  });

  if (breakdown.availableBalancePaise < amountPaise) {
    const holdSuffix =
      breakdown.unclearedChequePaise > 0
        ? "after holds, uncleared cheques, and liens"
        : "after holds and liens";
    throw new LedgerError(
      `Insufficient available balance (${formatInr(breakdown.availableBalancePaise)} available ${holdSuffix})`,
      400
    );
  }

  if (
    !skipMinBalance &&
    ["savings", "current"].includes(account.accountType) &&
    breakdown.minimumBalancePaise > 0 &&
    breakdown.withdrawableBalancePaise < amountPaise
  ) {
    throw new LedgerError(
      `Minimum balance of ${formatInr(breakdown.minimumBalancePaise)} must be maintained (${formatInr(breakdown.withdrawableBalancePaise)} withdrawable)`,
      400
    );
  }

  return breakdown;
};
