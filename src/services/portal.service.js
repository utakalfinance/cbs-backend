import Account from "../models/Account.js";
import Beneficiary from "../models/Beneficiary.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Transfer from "../models/Transfer.js";
import { LedgerError } from "../utils/LedgerError.js";
import { paiseToRupees } from "../utils/money.js";
import { buildProtectedStatementPdfBuffer } from "../utils/statementPdf.js";
import {
  buildProtectedFdCertificatePdfBuffer,
  buildProtectedLoanSchedulePdfBuffer,
  buildProtectedRdStatementPdfBuffer,
} from "../utils/productPdf.js";
import {
  getAccountBalanceBreakdownPaise,
  getAccountBalanceBreakdownsBatch,
  getAccountBalancesPaise,
} from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";

const ACCOUNT_SORT_ORDER = {
  savings: 0,
  current: 1,
  fixed_deposit: 2,
  recurring_deposit: 3,
};

export const getOwnedCustomerId = (user) => {
  if (!["customer", "associate"].includes(user?.role) || !user?.customer) {
    return null;
  }
  return user.customer;
};

const assertPasswordChanged = (user, actionDescription) => {
  if (user?.mustChangePassword) {
    throw new LedgerError(
      `You must change your temporary password before ${actionDescription}.`,
      403
    );
  }
};

export const fetchPortalOverview = async (user) => {
  const customerId = getOwnedCustomerId(user);
  if (!customerId) {
    throw new LedgerError("Customer portal access required", 403);
  }

  const [customer, accounts, activeFds, activeRds, activeLoans] =
    await Promise.all([
      Customer.findById(customerId)
        .select(
          "customerCode fullName fatherOrSpouseName dateOfBirth gender phone email address occupation kycStatus kycVerifiedAt aadhaarMasked panMasked homeBranch status portalEnabled membershipId membershipStatus membershipFeeAmount membershipPaidAt membershipSource"
        )
        .populate("homeBranch", "branchCode branchName ifscCode city state")
        .lean(),
      Account.find({ customer: customerId })
        .populate(
          "savingsProduct",
          "productCode productName schemeCategory minimumBalancePaise interestRate dailyWithdrawalLimitPaise dailyTransferLimitPaise portalEligible"
        )
        .populate("branch", "branchCode branchName ifscCode")
        .sort({ createdAt: -1 })
        .lean(),
      FixedDeposit.find({ customer: customerId, status: "active" })
        .select("principalPaise maturityAmountPaise")
        .lean(),
      RecurringDeposit.find({ customer: customerId, status: "active" })
        .select("monthlyInstallmentPaise installments")
        .lean(),
      Loan.find({
        customer: customerId,
        status: { $in: ["applied", "approved", "disbursed"] },
      })
        .select("status outstandingPrincipalPaise emiPaise")
        .lean(),
    ]);

  if (!customer) {
    throw new LedgerError("Customer profile not found", 404);
  }

  const accountIds = accounts.map((a) => a._id);
  const [balancesMap, breakdownsMap] = await Promise.all([
    getAccountBalancesPaise(accountIds),
    getAccountBalanceBreakdownsBatch(accounts),
  ]);

  let operativeBalancePaise = 0;
  let operativeAccountCount = 0;
  let totalRdAccountBalancePaise = 0;

  const enrichedAccounts = accounts
    .map((acc) => {
      const balPaise = balancesMap.get(String(acc._id)) || 0;
      const breakdown = breakdownsMap.get(String(acc._id));
      const availablePaise = breakdown?.availableBalancePaise ?? balPaise;
      const withdrawablePaise = breakdown?.withdrawableBalancePaise ?? balPaise;
      const minBalPaise = breakdown?.minimumBalancePaise ?? 0;

      if (["savings", "current"].includes(acc.accountType)) {
        operativeBalancePaise += balPaise;
        operativeAccountCount += 1;
      } else if (acc.accountType === "recurring_deposit") {
        totalRdAccountBalancePaise += balPaise;
      }
      return {
        ...acc,
        balancePaise: balPaise,
        balance: paiseToRupees(balPaise),
        availableBalancePaise: availablePaise,
        availableBalance: paiseToRupees(availablePaise),
        withdrawableBalancePaise: withdrawablePaise,
        withdrawableBalance: paiseToRupees(withdrawablePaise),
        minimumBalancePaise: minBalPaise,
        minimumBalance: paiseToRupees(minBalPaise),
      };
    })
    .sort((a, b) => {
      const typeDiff =
        (ACCOUNT_SORT_ORDER[a.accountType] ?? 9) -
        (ACCOUNT_SORT_ORDER[b.accountType] ?? 9);
      if (typeDiff !== 0) return typeDiff;
      if (a.status === "active" && b.status !== "active") return -1;
      if (b.status === "active" && a.status !== "active") return 1;
      return (b.balancePaise || 0) - (a.balancePaise || 0);
    });

  const recentTransfers = [];
  const recentLedgerEntries = accountIds.length
    ? await LedgerEntry.find({ account: { $in: accountIds } })
        .populate("account", "accountNumber accountType")
        .populate(
          "transaction",
          "referenceNumber transactionType description status approvedAt"
        )
        .sort({ postedAt: -1, _id: -1 })
        .limit(8)
        .lean()
    : [];

  const recentTransactions = recentLedgerEntries.map((entry) => ({
    ...entry,
    amount: paiseToRupees(entry.amountPaise || 0),
  }));

  const totalFdPrincipalPaise = activeFds.reduce(
    (sum, fd) => sum + (fd.principalPaise || 0),
    0
  );
  const totalTermDepositPaise =
    totalFdPrincipalPaise + totalRdAccountBalancePaise;
  const totalLoanOutstandingPaise = activeLoans.reduce(
    (sum, loan) =>
      loan.status === "disbursed"
        ? sum + (loan.outstandingPrincipalPaise || 0)
        : sum,
    0
  );

  return {
    customer,
    accounts: enrichedAccounts,
    summary: {
      totalAccounts: enrichedAccounts.length,
      operativeAccountCount,
      totalBalancePaise: operativeBalancePaise,
      totalBalance: paiseToRupees(operativeBalancePaise),
      activeFdCount: activeFds.length,
      totalFdPrincipalPaise,
      totalFdPrincipal: paiseToRupees(totalFdPrincipalPaise),
      activeRdCount: activeRds.length,
      totalRdDepositedPaise: totalRdAccountBalancePaise,
      totalRdDeposited: paiseToRupees(totalRdAccountBalancePaise),
      totalTermDepositPaise,
      totalTermDeposit: paiseToRupees(totalTermDepositPaise),
      activeLoanCount: activeLoans.length,
      totalLoanOutstandingPaise,
      totalLoanOutstanding: paiseToRupees(totalLoanOutstandingPaise),
    },
    recentTransfers,
    recentTransactions,
    security: {
      lastLogin: user?.lastLogin || null,
      email: user?.email || customer.email || "",
    },
  };
};

export const fetchPortalAccountStatement = async ({
  user,
  accountId,
  query = {},
}) => {
  const customerId = getOwnedCustomerId(user);
  assertValidObjectId(accountId, "Invalid account ID");

  const fromDateStr = String(query.fromDate || "").trim();
  const toDateStr = String(query.toDate || "").trim();
  const fromStart = fromDateStr ? new Date(`${fromDateStr}T00:00:00.000`) : null;
  const toEnd = toDateStr ? new Date(`${toDateStr}T23:59:59.999`) : null;

  if (fromStart && Number.isNaN(fromStart.getTime())) {
    throw new LedgerError("Invalid fromDate format.", 400);
  }
  if (toEnd && Number.isNaN(toEnd.getTime())) {
    throw new LedgerError("Invalid toDate format.", 400);
  }
  if (fromStart && toEnd && fromStart > toEnd) {
    throw new LedgerError("From date cannot be later than To date.", 400);
  }

  const account = await Account.findById(accountId)
    .populate("branch", "branchCode branchName ifscCode")
    .populate("savingsProduct", "productName minimumBalancePaise")
    .lean();
  if (!account) {
    throw new LedgerError("Account not found", 404);
  }

  if (String(account.customer) !== String(customerId)) {
    throw new LedgerError(
      "Access denied: account does not belong to your profile",
      403
    );
  }

  const hasDateRange = Boolean(fromStart || toEnd);
  const entryFilter = { account: account._id };
  if (hasDateRange) {
    entryFilter.postedAt = {};
    if (fromStart) entryFilter.postedAt.$gte = fromStart;
    if (toEnd) entryFilter.postedAt.$lte = toEnd;
  }

  const entryLimit = hasDateRange ? 1000 : 200;

  const [breakdown, entries, postRangeAgg] = await Promise.all([
    getAccountBalanceBreakdownPaise(account),
    LedgerEntry.find(entryFilter)
      .populate(
        "transaction",
        "referenceNumber transactionType description status approvedAt"
      )
      .sort({ postedAt: -1, _id: -1 })
      .limit(entryLimit)
      .lean(),
    toEnd
      ? LedgerEntry.aggregate([
          { $match: { account: account._id, postedAt: { $gt: toEnd } } },
          {
            $group: {
              _id: null,
              netDeltaPaise: {
                $sum: {
                  $cond: [
                    { $eq: ["$entryType", "credit"] },
                    "$amountPaise",
                    { $multiply: ["$amountPaise", -1] },
                  ],
                },
              },
            },
          },
        ])
      : Promise.resolve([]),
  ]);

  const balancePaise = breakdown.ledgerBalancePaise;
  const postRangeDeltaPaise = postRangeAgg?.[0]?.netDeltaPaise || 0;
  let runningCursorPaise = balancePaise - postRangeDeltaPaise;
  const entriesWithRunning = entries.map((e) => {
    const entryRunningPaise = runningCursorPaise;
    const amt = e.amountPaise || 0;
    runningCursorPaise -= e.entryType === "credit" ? amt : -amt;
    return {
      ...e,
      amount: paiseToRupees(amt),
      runningBalancePaise: entryRunningPaise,
      runningBalance: paiseToRupees(entryRunningPaise),
    };
  });

  return {
    account: {
      ...account,
      balancePaise,
      balance: paiseToRupees(balancePaise),
      availableBalancePaise: breakdown.availableBalancePaise,
      availableBalance: paiseToRupees(breakdown.availableBalancePaise),
      withdrawableBalancePaise: breakdown.withdrawableBalancePaise,
      withdrawableBalance: paiseToRupees(breakdown.withdrawableBalancePaise),
    },
    entries: entriesWithRunning,
  };
};

export const buildPortalAccountStatementPdf = async ({
  user,
  accountId,
  query = {},
}) => {
  const customerId = getOwnedCustomerId(user);
  const [{ account, entries }, customer] = await Promise.all([
    fetchPortalAccountStatement({ user, accountId, query }),
    Customer.findById(customerId)
      .select("customerCode fullName dateOfBirth homeBranch")
      .populate("homeBranch", "branchCode branchName ifscCode")
      .lean(),
  ]);

  if (!customer) {
    throw new LedgerError("Customer profile not found", 404);
  }

  const search = String(query.search || "").trim().toLowerCase();
  const entryType = String(query.entryType || "").trim();
  const fromDate = String(query.fromDate || "").trim();
  const toDate = String(query.toDate || "").trim();

  const fromMs = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : null;
  const toMs = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : null;

  const filteredEntries = entries.filter((entry) => {
    if (entryType && entry.entryType !== entryType) return false;
    const entryMs = new Date(entry.postedAt || entry.createdAt).getTime();
    if (fromMs !== null && !Number.isNaN(fromMs) && entryMs < fromMs) return false;
    if (toMs !== null && !Number.isNaN(toMs) && entryMs > toMs) return false;
    if (search) {
      const ref = String(entry.transaction?.referenceNumber || "").toLowerCase();
      const desc = String(
        entry.transaction?.description ||
          entry.transaction?.transactionType ||
          ""
      ).toLowerCase();
      if (!ref.includes(search) && !desc.includes(search)) return false;
    }
    return true;
  });

  const { buffer, hasDob } = await buildProtectedStatementPdfBuffer({
    customer,
    account,
    entries: filteredEntries,
    filters: { fromDate, toDate, entryType, search },
  });

  const dateStamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const safeAccNo = String(account.accountNumber || "account").replace(
    /[^a-zA-Z0-9_-]/g,
    ""
  );

  return {
    buffer,
    fileName: `Statement_${safeAccNo}_${dateStamp}.pdf`,
    accountNumber: account.accountNumber,
    entryCount: filteredEntries.length,
    hasDob,
  };
};

export const fetchPortalTermDeposits = async (user) => {
  const customerId = getOwnedCustomerId(user);
  const [fixedDeposits, recurringDeposits] = await Promise.all([
    FixedDeposit.find({ customer: customerId })
      .populate("account", "accountNumber")
      .sort({ openedAt: -1 })
      .lean(),
    RecurringDeposit.find({ customer: customerId })
      .populate("account", "accountNumber")
      .sort({ openedAt: -1 })
      .lean(),
  ]);

  return { fixedDeposits, recurringDeposits };
};

export const fetchPortalLoans = async (user) => {
  const customerId = getOwnedCustomerId(user);
  return Loan.find({ customer: customerId })
    .populate("loanProduct", "productName productCode")
    .populate("disbursementAccount", "accountNumber")
    .sort({ createdAt: -1 })
    .lean();
};

export const buildPortalFdCertificatePdf = async ({ user, fdId }) => {
  const customerId = getOwnedCustomerId(user);
  assertValidObjectId(fdId, "Invalid Fixed Deposit ID");

  const [fd, customer] = await Promise.all([
    FixedDeposit.findById(fdId).populate("account", "accountNumber").lean(),
    Customer.findById(customerId)
      .select("customerCode fullName dateOfBirth homeBranch")
      .populate("homeBranch", "branchCode branchName ifscCode")
      .lean(),
  ]);

  if (!fd) throw new LedgerError("Fixed Deposit not found", 404);
  if (String(fd.customer) !== String(customerId)) {
    throw new LedgerError("Access denied: FD does not belong to your profile", 403);
  }
  if (!customer) throw new LedgerError("Customer profile not found", 404);

  const { buffer } = await buildProtectedFdCertificatePdfBuffer({ customer, fd });
  const safeNum = String(fd.fdNumber || "FD").replace(/[^a-zA-Z0-9_-]/g, "");
  return {
    buffer,
    fileName: `FD_Certificate_${safeNum}.pdf`,
    refNumber: fd.fdNumber,
  };
};

export const buildPortalRdStatementPdf = async ({ user, rdId }) => {
  const customerId = getOwnedCustomerId(user);
  assertValidObjectId(rdId, "Invalid Recurring Deposit ID");

  const [rd, customer] = await Promise.all([
    RecurringDeposit.findById(rdId).populate("account", "accountNumber").lean(),
    Customer.findById(customerId)
      .select("customerCode fullName dateOfBirth homeBranch")
      .populate("homeBranch", "branchCode branchName ifscCode")
      .lean(),
  ]);

  if (!rd) throw new LedgerError("Recurring Deposit not found", 404);
  if (String(rd.customer) !== String(customerId)) {
    throw new LedgerError("Access denied: RD does not belong to your profile", 403);
  }
  if (!customer) throw new LedgerError("Customer profile not found", 404);

  const { buffer } = await buildProtectedRdStatementPdfBuffer({ customer, rd });
  const safeNum = String(rd.rdNumber || "RD").replace(/[^a-zA-Z0-9_-]/g, "");
  return {
    buffer,
    fileName: `RD_Statement_${safeNum}.pdf`,
    refNumber: rd.rdNumber,
  };
};

export const buildPortalLoanSchedulePdf = async ({ user, loanId }) => {
  const customerId = getOwnedCustomerId(user);
  assertValidObjectId(loanId, "Invalid Loan ID");

  const [loan, customer] = await Promise.all([
    Loan.findById(loanId)
      .populate("loanProduct", "productName productCode")
      .populate("disbursementAccount", "accountNumber")
      .lean(),
    Customer.findById(customerId)
      .select("customerCode fullName dateOfBirth homeBranch")
      .populate("homeBranch", "branchCode branchName ifscCode")
      .lean(),
  ]);

  if (!loan) throw new LedgerError("Loan not found", 404);
  if (String(loan.customer) !== String(customerId)) {
    throw new LedgerError("Access denied: Loan does not belong to your profile", 403);
  }
  if (!customer) throw new LedgerError("Customer profile not found", 404);

  const { buffer } = await buildProtectedLoanSchedulePdfBuffer({ customer, loan });
  const safeNum = String(loan.loanNumber || "LOAN").replace(/[^a-zA-Z0-9_-]/g, "");
  return {
    buffer,
    fileName: `Loan_Schedule_${safeNum}.pdf`,
    refNumber: loan.loanNumber,
  };
};

export const fetchPortalBeneficiaries = async (user) => {
  const customerId = getOwnedCustomerId(user);
  return Beneficiary.find({ customer: customerId })
    .populate("internalAccount", "accountNumber accountType status")
    .sort({ createdAt: -1 })
    .lean();
};

export const createPortalBeneficiaryForUser = async ({ user, body }) => {
  assertPasswordChanged(user, "managing beneficiaries");

  const customerId = getOwnedCustomerId(user);
  const {
    beneficiaryName,
    nickname = "",
    transferChannel,
    accountNumber = "",
    ifscCode = "",
    bankName = "",
    upiId = "",
  } = body;

  if (!beneficiaryName?.trim() || !transferChannel) {
    throw new LedgerError(
      "Beneficiary name and transfer channel are required",
      400
    );
  }

  let internalAccountId = null;
  let resolvedAccountNumber = accountNumber.trim();
  let resolvedBankName = bankName.trim();

  if (transferChannel === "internal") {
    if (!resolvedAccountNumber) {
      throw new LedgerError("Internal bank account number is required", 400);
    }

    const targetAcc = await Account.findOne({
      accountNumber: resolvedAccountNumber.toUpperCase(),
      status: "active",
    });
    if (!targetAcc) {
      throw new LedgerError("Active internal bank account not found", 404);
    }

    internalAccountId = targetAcc._id;
    resolvedAccountNumber = targetAcc.accountNumber;
    resolvedBankName = resolvedBankName || "Utkal Finance Nidhi Bank";
  }

  try {
    const beneficiary = await Beneficiary.create({
      customer: customerId,
      beneficiaryName: beneficiaryName.trim(),
      nickname: nickname.trim(),
      transferChannel,
      internalAccount: internalAccountId,
      accountNumber: resolvedAccountNumber,
      ifscCode: ifscCode.trim().toUpperCase(),
      bankName: resolvedBankName,
      upiId: upiId.trim().toLowerCase(),
      createdBy: user._id,
    });

    return Beneficiary.findById(beneficiary._id).populate(
      "internalAccount",
      "accountNumber accountType status"
    );
  } catch (error) {
    if (error.name === "ValidationError") {
      throw new LedgerError(
        Object.values(error.errors)[0]?.message || "Validation error",
        400
      );
    }
    throw error;
  }
};

export const togglePortalBeneficiaryStatusForUser = async ({ user, id }) => {
  const customerId = getOwnedCustomerId(user);
  assertValidObjectId(id, "Invalid beneficiary ID");

  const beneficiary = await Beneficiary.findById(id);
  if (!beneficiary) {
    throw new LedgerError("Beneficiary not found", 404);
  }

  if (String(beneficiary.customer) !== String(customerId)) {
    throw new LedgerError(
      "Access denied: beneficiary does not belong to your profile",
      403
    );
  }

  beneficiary.status = beneficiary.status === "active" ? "inactive" : "active";
  beneficiary.updatedBy = user._id;
  await beneficiary.save();

  return beneficiary;
};

export const fetchPortalTransfers = async (user) => {
  const customerId = getOwnedCustomerId(user);
  const ownedAccounts = await Account.find({ customer: customerId })
    .select("_id")
    .lean();
  const accountIds = ownedAccounts.map((a) => a._id);

  return accountIds.length
    ? Transfer.find({
        $or: [
          { fromAccount: { $in: accountIds } },
          { toAccount: { $in: accountIds } },
        ],
      })
        .populate("fromAccount", "accountNumber accountType")
        .populate("toAccount", "accountNumber accountType")
        .populate(
          "beneficiary",
          "beneficiaryName transferChannel accountNumber upiId"
        )
        .sort({ createdAt: -1 })
        .limit(50)
        .lean()
    : [];
};

export const validateAndResolvePortalTransfer = async ({ user, body }) => {
  assertPasswordChanged(user, "initiating transfers");

  const customerId = getOwnedCustomerId(user);
  const { fromAccountId, beneficiaryId, toAccountNumber, paymentRail = "internal" } =
    body;

  assertValidObjectId(fromAccountId, "Valid source account ID is required");

  const fromAccount = await Account.findById(fromAccountId)
    .populate("savingsProduct", "productName portalEligible")
    .lean();
  if (!fromAccount) {
    throw new LedgerError("Source account not found", 404);
  }

  if (String(fromAccount.customer) !== String(customerId)) {
    throw new LedgerError(
      "Access denied: source account does not belong to your profile",
      403
    );
  }

  if (!["savings", "current"].includes(fromAccount.accountType)) {
    throw new LedgerError(
      "Transfers can only be initiated from an active Savings or Current account.",
      400
    );
  }

  if (
    fromAccount.savingsProduct &&
    fromAccount.savingsProduct.portalEligible === false
  ) {
    throw new LedgerError(
      `Online portal transfers are disabled for the ${fromAccount.savingsProduct.productName} scheme.`,
      403
    );
  }

  if (beneficiaryId) {
    assertValidObjectId(beneficiaryId, "Invalid beneficiary ID");
    const ben = await Beneficiary.findById(beneficiaryId).lean();
    if (!ben) {
      throw new LedgerError("Beneficiary not found", 404);
    }
    if (String(ben.customer) !== String(customerId)) {
      throw new LedgerError(
        "Access denied: beneficiary does not belong to your profile",
        403
      );
    }
  }

  if (
    paymentRail === "internal" &&
    !body.toAccountId &&
    !beneficiaryId &&
    toAccountNumber?.trim()
  ) {
    const destAcc = await Account.findOne({
      accountNumber: toAccountNumber.trim().toUpperCase(),
    }).lean();
    if (!destAcc) {
      throw new LedgerError("Destination account number not found", 404);
    }
    body.toAccountId = String(destAcc._id);
  }
};
