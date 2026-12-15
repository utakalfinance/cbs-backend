import Account from "../models/Account.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Transaction from "../models/Transaction.js";
import { sendTransactionAlertEmail } from "../utils/emailService.js";
import { getAccountBalanceBreakdownPaise } from "./ledgerBalance.service.js";

const OPERATIVE_ACCOUNT_TYPES = new Set(["savings", "current"]);
const SESSION_POLL_INTERVAL_MS = 50;
const SESSION_POLL_TIMEOUT_MS = 10000;
const LEDGER_READ_RETRY_DELAYS_MS = [150, 350, 700];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForSessionToFinish = async (session) => {
  if (!session) return;

  const deadline = Date.now() + SESSION_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (session.hasEnded) {
      return;
    }
    await sleep(SESSION_POLL_INTERVAL_MS);
  }
};

const loadCommittedLedgerEntries = async (transactionId) => {
  let entries = await LedgerEntry.find({ transaction: transactionId })
    .select("account entryType amountPaise postedAt")
    .lean();

  if (entries.length > 0) return entries;

  for (const delayMs of LEDGER_READ_RETRY_DELAYS_MS) {
    await sleep(delayMs);
    entries = await LedgerEntry.find({ transaction: transactionId })
      .select("account entryType amountPaise postedAt")
      .lean();
    if (entries.length > 0) return entries;
  }

  return entries;
};

export const dispatchTransactionAlerts = async (transactionId) => {
  if (!transactionId) return [];

  const entries = await loadCommittedLedgerEntries(transactionId);

  if (!entries.length) {
    // Outer MongoDB transaction rolled back or entry not committed — do not notify.
    return [];
  }

  const transaction = await Transaction.findById(transactionId)
    .select(
      "referenceNumber transactionType category channel description utrNumber status ledgerPostedAt"
    )
    .lean();

  if (!transaction || transaction.status === "rejected") {
    return [];
  }

  const accountIds = [...new Set(entries.map((e) => String(e.account)))];
  const accounts = await Account.find({ _id: { $in: accountIds } })
    .select("accountNumber accountType customer branch savingsProduct lienAmountPaise")
    .populate("customer", "fullName email communicationPreference customerCode homeBranch")
    .populate("branch", "branchName branchCode ifscCode")
    .populate("savingsProduct", "minimumBalancePaise")
    .lean();

  const accountMap = new Map(accounts.map((acc) => [String(acc._id), acc]));
  const results = [];

  for (const entry of entries) {
    const account = accountMap.get(String(entry.account));
    if (!account || !OPERATIVE_ACCOUNT_TYPES.has(account.accountType)) {
      continue;
    }

    const customer = account.customer;
    if (!customer) continue;

    try {
      const breakdown = await getAccountBalanceBreakdownPaise(account);
      const result = await sendTransactionAlertEmail({
        customer,
        account,
        entryType: entry.entryType,
        amountPaise: entry.amountPaise,
        availableBalancePaise: breakdown.availableBalancePaise,
        ledgerBalancePaise: breakdown.ledgerBalancePaise,
        transaction,
        postedAt: entry.postedAt || transaction.ledgerPostedAt || new Date(),
      });
      results.push({
        accountId: String(account._id),
        entryType: entry.entryType,
        ...result,
      });
      console.log(
        `[tx-alert] tx=${transaction.referenceNumber} type=${entry.entryType} to=${customer.email || "none"} delivered=${Boolean(result?.delivered)} mode=${result?.mode || "unknown"}${result?.reason ? ` reason=${result.reason}` : ""}`
      );
    } catch (err) {
      console.error(
        `Transaction alert dispatch failed for tx ${transactionId} / acc ${account._id}:`,
        err.message
      );
      results.push({
        accountId: String(account._id),
        entryType: entry.entryType,
        delivered: false,
        mode: "dispatch_error",
        reason: err.message,
      });
    }
  }

  return results;
};

/**
 * Fires non-blocking post-commit email alerts for a posted ledger transaction.
 * Waits until any active MongoDB session commits/ends, verifies the LedgerEntry
 * actually persisted (skipping rolled-back transactions), and never throws.
 */
export const scheduleTransactionAlertEmails = (transactionId, session = null) => {
  if (!transactionId) return;

  setImmediate(() => {
    void (async () => {
      try {
        await waitForSessionToFinish(session);
        await dispatchTransactionAlerts(transactionId);
      } catch (err) {
        console.error(
          `Scheduled transaction alert failed for tx ${transactionId}:`,
          err.message
        );
      }
    })();
  });
};
