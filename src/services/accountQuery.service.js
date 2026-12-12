import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import LedgerEntry from "../models/LedgerEntry.js";
import SystemSetting from "../models/SystemSetting.js";
import Transfer from "../models/Transfer.js";
import Withdrawal from "../models/Withdrawal.js";
import {
  ACCOUNT_POPULATE,
  ACCOUNT_STATUSES,
  ACCOUNT_TYPES,
  assertAccountBranchAccess,
  buildAccountBranchScopeFilter,
  formatAccountForUser,
  isPhotoKycDoc,
  isSignatureKycDoc,
  mapAccountWithBreakdown,
} from "./accountValidation.service.js";
import {
  getAccountBalanceBreakdownPaise,
  getAccountBalanceBreakdownsBatch,
  LedgerError,
} from "./ledger.service.js";
import { paiseToRupees } from "../utils/money.js";

export const listAccountsForUser = async ({ query, user }) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));
  const skip = (page - 1) * limit;

  const branchScope = await buildAccountBranchScopeFilter(user);
  const conditions = [];
  if (Object.keys(branchScope).length > 0) {
    conditions.push(branchScope);
  }

  if (query.status) {
    if (!ACCOUNT_STATUSES.includes(query.status)) {
      throw new LedgerError("Invalid account status.", 400);
    }
    conditions.push({ status: query.status });
  }

  if (query.accountType) {
    if (!ACCOUNT_TYPES.includes(query.accountType)) {
      throw new LedgerError("Invalid account type.", 400);
    }
    conditions.push({ accountType: query.accountType });
  }

  if (query.customerId) {
    if (!mongoose.isValidObjectId(query.customerId)) {
      throw new LedgerError("Invalid customer ID.", 400);
    }
    conditions.push({ customer: query.customerId });
  }

  if (query.search?.trim()) {
    const search = query.search.trim().slice(0, 100);
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const matchingCustomers = await Customer.find({
      $or: [
        { fullName: { $regex: escaped, $options: "i" } },
        { customerCode: { $regex: escaped, $options: "i" } },
      ],
    })
      .limit(200)
      .select("_id")
      .lean();

    conditions.push({
      $or: [
        { accountNumber: { $regex: escaped, $options: "i" } },
        { customer: { $in: matchingCustomers.map((c) => c._id) } },
      ],
    });
  }

  const filter =
    conditions.length === 0
      ? {}
      : conditions.length === 1
        ? conditions[0]
        : { $and: conditions };

  const [accounts, total, statusCountsAgg] = await Promise.all([
    Account.find(filter)
      .populate({
        path: "customer",
        select: "customerCode fullName phone homeBranch taxIdType panMasked kycStatus",
        populate: { path: "homeBranch", select: "branchCode branchName ifscCode" },
      })
      .populate("branch", "branchCode branchName ifscCode")
      .populate(
        "savingsProduct",
        "productCode productName schemeCategory minimumBalancePaise interestRate dailyWithdrawalLimitPaise dailyTransferLimitPaise portalEligible"
      )
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Account.countDocuments(filter),
    Account.aggregate([
      { $match: branchScope },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  const breakdownsMap = await getAccountBalanceBreakdownsBatch(accounts);

  const accountsWithBalances = accounts.map((account) => {
    const b = breakdownsMap.get(account._id.toString()) || {
      ledgerBalancePaise: 0,
      pendingHoldPaise: 0,
      unclearedChequePaise: 0,
      lienAmountPaise: account.lienAmountPaise || 0,
      minimumBalancePaise: 0,
      availableBalancePaise: 0,
      withdrawableBalancePaise: 0,
    };
    return formatAccountForUser(mapAccountWithBreakdown(account, b, true), user);
  });

  const summary = {
    total: 0,
    pending: 0,
    active: 0,
    inactive: 0,
    dormant: 0,
    frozen: 0,
    closed: 0,
    rejected: 0,
  };
  for (const row of statusCountsAgg) {
    if (row._id && row._id in summary) {
      summary[row._id] = row.count;
    }
    summary.total += row.count;
  }

  return {
    data: accountsWithBalances,
    summary,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const getAccountDetailsForUser = async ({ accountId, user }) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const account = await Account.findById(accountId)
    .populate(ACCOUNT_POPULATE)
    .lean();

  if (!account) {
    throw new LedgerError("Account not found.", 404);
  }

  await assertAccountBranchAccess(user, account);

  const b = await getAccountBalanceBreakdownPaise(account);
  return formatAccountForUser(mapAccountWithBreakdown(account, b, true), user);
};

export const getAccountBalanceForUser = async ({ accountId, user }) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const account = await Account.findById(accountId)
    .populate(
      "customer",
      "homeBranch fullName customerCode panMasked taxIdType kycStatus kycDocuments"
    )
    .populate("branch", "branchCode branchName ifscCode")
    .populate(
      "savingsProduct",
      "productCode productName schemeCategory dailyWithdrawalLimitPaise dailyTransferLimitPaise minimumBalancePaise"
    )
    .lean();

  if (!account) {
    throw new LedgerError("Account not found.", 404);
  }

  await assertAccountBranchAccess(user, account);

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [b, todayWdAgg, todayTrfAgg, sysSettings] = await Promise.all([
    getAccountBalanceBreakdownPaise(account),
    Withdrawal.aggregate([
      {
        $match: {
          account: account._id,
          status: { $in: ["pending", "approved"] },
          createdAt: { $gte: startOfDay },
        },
      },
      { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
    ]),
    Transfer.aggregate([
      {
        $match: {
          fromAccount: account._id,
          status: { $in: ["pending", "approved"] },
          createdAt: { $gte: startOfDay },
        },
      },
      { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
    ]),
    SystemSetting.findOne({ configKey: "DEFAULT" })
      .select(
        "limits.dailyWithdrawalLimitPaise limits.maxSingleWithdrawalPaise limits.dailyTransferLimitPaise limits.maxSingleTransferPaise"
      )
      .lean(),
  ]);

  const usedWithdrawalTodayPaise = todayWdAgg[0]?.totalPaise || 0;
  const schemeDailyLimit = account.savingsProduct?.dailyWithdrawalLimitPaise;
  const dailyWithdrawalLimitPaise = Number.isInteger(schemeDailyLimit)
    ? schemeDailyLimit
    : Number.isSafeInteger(sysSettings?.limits?.dailyWithdrawalLimitPaise)
      ? sysSettings.limits.dailyWithdrawalLimitPaise
      : 20000000;
  const remainingDailyWithdrawalPaise = Math.max(
    0,
    dailyWithdrawalLimitPaise - usedWithdrawalTodayPaise
  );

  const usedTransferTodayPaise = todayTrfAgg[0]?.totalPaise || 0;
  const schemeTransferDailyLimit = account.savingsProduct?.dailyTransferLimitPaise;
  const dailyTransferLimitPaise = Number.isInteger(schemeTransferDailyLimit)
    ? schemeTransferDailyLimit
    : Number.isSafeInteger(sysSettings?.limits?.dailyTransferLimitPaise)
      ? sysSettings.limits.dailyTransferLimitPaise
      : 50000000;
  const remainingDailyTransferPaise = Math.max(
    0,
    dailyTransferLimitPaise - usedTransferTodayPaise
  );

  const kycDocs = Array.isArray(account.customer?.kycDocuments)
    ? account.customer.kycDocuments
    : [];
  const photoDoc = kycDocs.find(isPhotoKycDoc);
  const signatureDoc = kycDocs.find(isSignatureKycDoc);

  return {
    accountId: account._id,
    accountNumber: account.accountNumber,
    accountType: account.accountType,
    currency: account.currency,
    status: account.status,
    freezeType: account.freezeType || "",
    branch: account.branch || account.customer?.homeBranch || null,
    savingsProduct: account.savingsProduct || null,
    customer: account.customer
      ? {
          _id: account.customer._id,
          fullName: account.customer.fullName,
          customerCode: account.customer.customerCode,
          panMasked: account.customer.panMasked || "",
          taxIdType: account.customer.taxIdType || "pan",
          kycStatus: account.customer.kycStatus,
          hasPhotoOnFile: Boolean(photoDoc),
          photoFileName: photoDoc?.fileName || "",
          photoReviewStatus: photoDoc?.reviewStatus || "",
          hasSignatureOnFile: Boolean(signatureDoc),
          signatureFileName: signatureDoc?.fileName || "",
          signatureReviewStatus: signatureDoc?.reviewStatus || "",
        }
      : null,
    balancePaise: b.ledgerBalancePaise,
    balance: paiseToRupees(b.ledgerBalancePaise),
    pendingHoldPaise: b.pendingHoldPaise,
    pendingHold: paiseToRupees(b.pendingHoldPaise),
    unclearedChequePaise: b.unclearedChequePaise,
    unclearedCheque: paiseToRupees(b.unclearedChequePaise),
    lienAmountPaise: b.lienAmountPaise,
    lienAmount: paiseToRupees(b.lienAmountPaise),
    minimumBalancePaise: b.minimumBalancePaise,
    minimumBalance: paiseToRupees(b.minimumBalancePaise),
    availableBalancePaise: b.availableBalancePaise,
    availableBalance: paiseToRupees(b.availableBalancePaise),
    withdrawableBalancePaise: b.withdrawableBalancePaise,
    withdrawableBalance: paiseToRupees(b.withdrawableBalancePaise),
    usedWithdrawalToday: paiseToRupees(usedWithdrawalTodayPaise),
    dailyWithdrawalLimit: paiseToRupees(dailyWithdrawalLimitPaise),
    remainingDailyWithdrawal: paiseToRupees(remainingDailyWithdrawalPaise),
    maxSingleWithdrawal: paiseToRupees(
      sysSettings?.limits?.maxSingleWithdrawalPaise ?? 50000000
    ),
    usedTransferToday: paiseToRupees(usedTransferTodayPaise),
    dailyTransferLimit: paiseToRupees(dailyTransferLimitPaise),
    remainingDailyTransfer: paiseToRupees(remainingDailyTransferPaise),
    maxSingleTransfer: paiseToRupees(
      sysSettings?.limits?.maxSingleTransferPaise ?? 100000000
    ),
  };
};

export const getAccountStatementForUser = async ({ accountId, query, user }) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const account = await Account.findById(accountId)
    .populate("customer", "customerCode fullName homeBranch")
    .populate("branch", "branchCode branchName ifscCode")
    .lean();

  if (!account) {
    throw new LedgerError("Account not found.", 404);
  }

  await assertAccountBranchAccess(user, account);

  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const skip = (page - 1) * limit;

  const entryFilter = { account: account._id };
  const dateCond = {};
  let parsedToEnd = null;

  if (query.fromDate) {
    const from = new Date(query.fromDate);
    if (Number.isNaN(from.getTime())) {
      throw new LedgerError("Invalid fromDate filter.", 400);
    }
    from.setHours(0, 0, 0, 0);
    dateCond.$gte = from;
  }

  if (query.toDate) {
    const to = new Date(query.toDate);
    if (Number.isNaN(to.getTime())) {
      throw new LedgerError("Invalid toDate filter.", 400);
    }
    to.setHours(23, 59, 59, 999);
    parsedToEnd = to;
    dateCond.$lte = to;
  }

  if (Object.keys(dateCond).length > 0) {
    entryFilter.postedAt = dateCond;
  }

  const windowClosingMatch = {
    account: account._id,
    ...(parsedToEnd ? { postedAt: { $lte: parsedToEnd } } : {}),
  };

  const [entries, total, breakdown, closingWindowAgg, skippedEntries] =
    await Promise.all([
      LedgerEntry.find(entryFilter)
        .populate(
          "transaction",
          "referenceNumber transactionType description status approvedAt"
        )
        .populate("postedBy", "name employeeId")
        .sort({ postedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      LedgerEntry.countDocuments(entryFilter),
      getAccountBalanceBreakdownPaise(account),
      LedgerEntry.aggregate([
        { $match: windowClosingMatch },
        {
          $group: {
            _id: null,
            balancePaise: {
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
      ]),
      skip > 0
        ? LedgerEntry.find(entryFilter)
            .select("entryType amountPaise")
            .sort({ postedAt: -1, _id: -1 })
            .limit(skip)
            .lean()
        : Promise.resolve([]),
    ]);

  const windowClosingPaise = closingWindowAgg[0]?.balancePaise ?? 0;
  const skippedNetPaise = skippedEntries.reduce(
    (sum, e) => sum + (e.entryType === "credit" ? e.amountPaise : -e.amountPaise),
    0
  );

  let runningPaise = windowClosingPaise - skippedNetPaise;
  const enrichedEntries = entries.map((entry) => {
    const postTxnBalancePaise = runningPaise;
    const signed = entry.entryType === "credit" ? entry.amountPaise : -entry.amountPaise;
    runningPaise -= signed;

    return {
      ...entry,
      amount: paiseToRupees(entry.amountPaise || 0),
      runningBalancePaise: postTxnBalancePaise,
      runningBalance: paiseToRupees(postTxnBalancePaise),
    };
  });

  return {
    account: {
      _id: account._id,
      accountNumber: account.accountNumber,
      accountType: account.accountType,
      accountMode: account.accountMode,
      modeOfOperation: account.modeOfOperation,
      status: account.status,
      currency: account.currency,
      customer: account.customer,
      branch: account.branch,
    },
    balanceBreakdown: {
      ledgerBalancePaise: breakdown.ledgerBalancePaise,
      ledgerBalance: paiseToRupees(breakdown.ledgerBalancePaise),
      pendingHoldPaise: breakdown.pendingHoldPaise,
      pendingHold: paiseToRupees(breakdown.pendingHoldPaise),
      unclearedChequePaise: breakdown.unclearedChequePaise,
      unclearedCheque: paiseToRupees(breakdown.unclearedChequePaise),
      lienAmountPaise: breakdown.lienAmountPaise,
      lienAmount: paiseToRupees(breakdown.lienAmountPaise),
      minimumBalancePaise: breakdown.minimumBalancePaise,
      minimumBalance: paiseToRupees(breakdown.minimumBalancePaise),
      availableBalancePaise: breakdown.availableBalancePaise,
      availableBalance: paiseToRupees(breakdown.availableBalancePaise),
      withdrawableBalancePaise: breakdown.withdrawableBalancePaise,
      withdrawableBalance: paiseToRupees(breakdown.withdrawableBalancePaise),
    },
    entries: enrichedEntries,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};
