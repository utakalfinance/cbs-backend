import {
  ensureGLAccountsByCodes,
  LIABILITY_CODE_BY_ACCOUNT_TYPE,
} from "./glChartOfAccounts.service.js";
import { postJournalEntry } from "./glJournal.service.js";
import { LedgerError } from "../utils/LedgerError.js";

const resolveContraGLCode = (transaction) => {
  if (transaction.settlementGlCode) {
    return transaction.settlementGlCode;
  }

  const channel = transaction.channel || "system";

  if (transaction.transactionType === "deposit") {
    if (channel === "cheque") return "1004";
    if (channel === "transfer" || channel === "internal") return "1002";
    if (["neft", "rtgs", "imps", "upi"].includes(channel)) return "2004";
    return "1001";
  }

  if (transaction.transactionType === "withdrawal") {
    if (["cheque", "transfer", "internal"].includes(channel)) return "1002";
    if (["neft", "rtgs", "imps", "upi"].includes(channel)) return "2004";
    return "1001";
  }

  return "1001";
};

/**
 * Automatically posts a balanced GL journal entry for customer ledger transactions
 * using channel-accurate cash, clearing, settlement, and liability accounts.
 */
export const postCustomerTransactionGLJournal = async ({
  transaction,
  fromAccountDoc,
  toAccountDoc,
  postedBy,
  session,
}) => {
  const neededCodes = new Set();
  if (fromAccountDoc) {
    neededCodes.add(
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001"
    );
  }
  if (toAccountDoc) {
    neededCodes.add(
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001"
    );
  }

  const contraCode =
    transaction.transactionType === "transfer"
      ? null
      : resolveContraGLCode(transaction);
  if (contraCode) {
    neededCodes.add(contraCode);
  }

  const byCode = await ensureGLAccountsByCodes(
    Array.from(neededCodes),
    postedBy,
    session
  );

  const amountPaise = transaction.amountPaise;
  const channelLabel = (transaction.channel || "system").toUpperCase();
  let lines = [];

  if (transaction.transactionType === "deposit" && toAccountDoc) {
    const liabCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(contraCode),
        entryType: "debit",
        amountPaise,
        description: `${channelLabel} receipt for ${toAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(liabCode),
        entryType: "credit",
        amountPaise,
        description: `Customer deposit ${toAccountDoc.accountNumber}`,
      },
    ];
  } else if (transaction.transactionType === "withdrawal" && fromAccountDoc) {
    const liabCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(liabCode),
        entryType: "debit",
        amountPaise,
        description: `Customer debit ${fromAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(contraCode),
        entryType: "credit",
        amountPaise,
        description: `${channelLabel} payout/clearing for ${fromAccountDoc.accountNumber}`,
      },
    ];
  } else if (
    transaction.transactionType === "transfer" &&
    fromAccountDoc &&
    toAccountDoc
  ) {
    const fromCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[fromAccountDoc.accountType] || "2001";
    const toCode =
      LIABILITY_CODE_BY_ACCOUNT_TYPE[toAccountDoc.accountType] || "2001";
    lines = [
      {
        glAccount: byCode.get(fromCode),
        entryType: "debit",
        amountPaise,
        description: `Transfer out from ${fromAccountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get(toCode),
        entryType: "credit",
        amountPaise,
        description: `Transfer in to ${toAccountDoc.accountNumber}`,
      },
    ];
  } else {
    throw new LedgerError(
      "Unable to determine GL journal lines for customer transaction",
      400
    );
  }

  return postJournalEntry({
    narration:
      transaction.description ||
      `${transaction.transactionType.toUpperCase()} (${transaction.referenceNumber})`,
    lines,
    postedBy,
    sourceModule: transaction.transactionType,
    referenceId: transaction._id,
    referenceNumber: transaction.referenceNumber,
    session,
  });
};

/**
 * Posts clearing settlement GL journal when a deposited cheque clears:
 * Debit 1002 (Bank Settlement Account) / Credit 1004 (Cheque Clearing Receivable).
 */
export const postChequeClearanceGLJournal = async ({
  deposit,
  clearingReference = "",
  postedBy,
  session,
}) => {
  const byCode = await ensureGLAccountsByCodes(["1002", "1004"], postedBy, session);
  const amountPaise = deposit.amountPaise;

  return postJournalEntry({
    narration: `Cheque cleared (${deposit.depositReference}${clearingReference ? ` • ${clearingReference}` : ""})`,
    lines: [
      {
        glAccount: byCode.get("1002"),
        entryType: "debit",
        amountPaise,
        description: `Bank settlement for cheque #${deposit.chequeNumber}`,
      },
      {
        glAccount: byCode.get("1004"),
        entryType: "credit",
        amountPaise,
        description: `Clear cheque receivable (${deposit.depositReference})`,
      },
    ],
    postedBy,
    sourceModule: "clearing",
    referenceId: deposit._id,
    referenceNumber: deposit.depositReference,
    session,
  });
};

/**
 * Posts settlement GL journal when a queued outward payment rail settles:
 * Debit 2004 (Outward Clearing Payable) / Credit 1002 (Bank Settlement Account).
 */
export const postExternalTransferSettlementGLJournal = async ({
  transfer,
  utrNumber = "",
  postedBy,
  session,
}) => {
  const byCode = await ensureGLAccountsByCodes(["1002", "2004"], postedBy, session);
  const amountPaise = transfer.amountPaise;
  const rail = (transfer.paymentRail || "external").toUpperCase();

  return postJournalEntry({
    narration: `${rail} settlement (${transfer.transferReference}${utrNumber ? ` • UTR ${utrNumber}` : ""})`,
    lines: [
      {
        glAccount: byCode.get("2004"),
        entryType: "debit",
        amountPaise,
        description: `Clear ${rail} outward payable (${transfer.transferReference})`,
      },
      {
        glAccount: byCode.get("1002"),
        entryType: "credit",
        amountPaise,
        description: `${rail} settlement outflow${utrNumber ? ` (${utrNumber})` : ""}`,
      },
    ],
    postedBy,
    sourceModule: "settlement",
    referenceId: transfer._id,
    referenceNumber: transfer.transferReference,
    session,
  });
};

/**
 * Posts a customer service charge GL journal:
 * Debit Customer Liability (2001-2003) / Credit 4001 (Service Charge Income).
 */
export const postServiceChargeGLJournal = async ({
  accountDoc,
  amountPaise,
  narration,
  referenceId,
  referenceNumber,
  postedBy,
  session,
}) => {
  const liabCode =
    LIABILITY_CODE_BY_ACCOUNT_TYPE[accountDoc?.accountType] || "2001";
  const byCode = await ensureGLAccountsByCodes([liabCode, "4001"], postedBy, session);

  return postJournalEntry({
    narration,
    lines: [
      {
        glAccount: byCode.get(liabCode),
        entryType: "debit",
        amountPaise,
        description: `Service fee debit ${accountDoc.accountNumber}`,
      },
      {
        glAccount: byCode.get("4001"),
        entryType: "credit",
        amountPaise,
        description: narration.slice(0, 200),
      },
    ],
    postedBy,
    sourceModule: "clearing",
    referenceId,
    referenceNumber,
    session,
  });
};
