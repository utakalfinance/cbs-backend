import Customer from "../models/Customer.js";
import Account from "../models/Account.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Transaction from "../models/Transaction.js";
import Deposit from "../models/Deposit.js";
import Withdrawal from "../models/Withdrawal.js";
import Transfer from "../models/Transfer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import Employee from "../models/Employee.js";
import Branch from "../models/Branch.js";
import SavingsProduct from "../models/SavingsProduct.js";
import TermDepositProduct from "../models/TermDepositProduct.js";
import LoanProduct from "../models/LoanProduct.js";
import { ensureDefaultTermDepositProducts } from "../controllers/termDepositProduct.controller.js";
import { getTrialBalance } from "./gl.service.js";
import { LedgerError } from "./ledger.service.js";
import { paiseToRupees } from "../utils/money.js";

const buildDateRange = (fromDate, toDate) => {
  if (!fromDate && !toDate) return null;

  const range = {};
  if (fromDate) {
    const start = new Date(fromDate);
    if (Number.isNaN(start.getTime())) {
      throw new LedgerError("Invalid fromDate filter", 400);
    }
    start.setUTCHours(0, 0, 0, 0);
    range.$gte = start;
  }

  if (toDate) {
    const end = new Date(toDate);
    if (Number.isNaN(end.getTime())) {
      throw new LedgerError("Invalid toDate filter", 400);
    }
    end.setUTCHours(23, 59, 59, 999);
    range.$lte = end;
  }

  if (range.$gte && range.$lte && range.$gte > range.$lte) {
    throw new LedgerError("fromDate cannot be after toDate", 400);
  }

  return range;
};

const toMoneyPair = (paise = 0) => ({
  paise,
  rupees: paiseToRupees(paise),
});

export const getExecutiveSummary = async ({ fromDate, toDate } = {}) => {
  const dateRange = buildDateRange(fromDate, toDate);
  const createdAtFilter = dateRange ? { createdAt: dateRange } : {};
  const approvedAtFilter = dateRange ? { approvedAt: dateRange } : {};
  const now = new Date();

  const [
    customerCounts,
    accountCounts,
    ledgerTotals,
    depositStats,
    withdrawalStats,
    transferStats,
    pendingCounts,
    fdStats,
    rdList,
    loanStats,
    repaymentStats,
    overdueAgg,
    branchCount,
    activeStaffCount,
  ] = await Promise.all([
    Customer.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
          kycVerified: {
            $sum: { $cond: [{ $eq: ["$kycStatus", "verified"] }, 1, 0] },
          },
          kycPending: {
            $sum: { $cond: [{ $eq: ["$kycStatus", "pending"] }, 1, 0] },
          },
        },
      },
    ]),
    Account.aggregate([
      {
        $group: {
          _id: { type: "$accountType", status: "$status" },
          count: { $sum: 1 },
        },
      },
    ]),
    LedgerEntry.aggregate([
      ...(dateRange ? [{ $match: { postedAt: dateRange } }] : []),
      {
        $group: {
          _id: "$entryType",
          totalPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]),
    Deposit.aggregate([
      { $match: { status: "approved", ...approvedAtFilter } },
      {
        $group: {
          _id: "$paymentMode",
          count: { $sum: 1 },
          totalPaise: { $sum: "$amountPaise" },
        },
      },
    ]),
    Withdrawal.aggregate([
      { $match: { status: "approved", ...approvedAtFilter } },
      {
        $group: {
          _id: "$withdrawalMode",
          count: { $sum: 1 },
          totalPaise: { $sum: "$amountPaise" },
        },
      },
    ]),
    Transfer.aggregate([
      { $match: { status: "approved", ...approvedAtFilter } },
      {
        $group: {
          _id: "$transferScope",
          count: { $sum: 1 },
          totalPaise: { $sum: "$amountPaise" },
        },
      },
    ]),
    Promise.all([
      Deposit.countDocuments({ status: { $in: ["pending", "verified"] } }),
      Withdrawal.countDocuments({ status: "pending" }),
      Transfer.countDocuments({ status: "pending" }),
      Loan.countDocuments({ status: "applied" }),
      Deposit.countDocuments({ status: "approved", reversalStatus: "pending" }),
      Withdrawal.countDocuments({ status: "approved", reversalStatus: "pending" }),
      Transfer.countDocuments({ status: "approved", reversalStatus: "pending" }),
    ]),
    FixedDeposit.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          principalPaise: { $sum: "$principalPaise" },
          maturityPaise: { $sum: "$maturityAmountPaise" },
        },
      },
    ]),
    RecurringDeposit.find(createdAtFilter)
      .select("status monthlyInstallmentPaise installments")
      .lean(),
    Loan.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          principalPaise: { $sum: "$principalPaise" },
          outstandingPaise: { $sum: "$outstandingPrincipalPaise" },
          repaidPaise: { $sum: "$totalRepaidPaise" },
        },
      },
    ]),
    LoanRepayment.aggregate([
      ...(dateRange ? [{ $match: { createdAt: dateRange } }] : []),
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalPaise: { $sum: "$amountPaise" },
          principalPaidPaise: { $sum: "$principalPaidPaise" },
          interestPaidPaise: { $sum: "$interestPaidPaise" },
          penaltyPaidPaise: { $sum: "$penaltyPaidPaise" },
        },
      },
    ]),
    Loan.aggregate([
      { $match: { status: "disbursed" } },
      { $unwind: "$emiSchedule" },
      {
        $match: {
          $or: [
            { "emiSchedule.status": "overdue" },
            {
              "emiSchedule.status": "pending",
              "emiSchedule.dueDate": { $lt: now },
            },
          ],
        },
      },
      {
        $group: {
          _id: null,
          overdueInstallments: { $sum: 1 },
          overdueAmountPaise: {
            $sum: {
              $max: [
                0,
                {
                  $subtract: [
                    "$emiSchedule.emiPaise",
                    "$emiSchedule.paidAmountPaise",
                  ],
                },
              ],
            },
          },
          affectedLoans: { $addToSet: "$_id" },
        },
      },
    ]),
    Branch.countDocuments({ status: "active" }),
    Employee.countDocuments({ employmentStatus: "active" }),
  ]);

  const cust = customerCounts[0] || {
    total: 0,
    active: 0,
    kycVerified: 0,
    kycPending: 0,
  };

  const accountsSummary = {
    total: 0,
    active: 0,
    byType: { savings: 0, current: 0, fixed_deposit: 0, recurring_deposit: 0 },
  };
  for (const row of accountCounts) {
    accountsSummary.total += row.count;
    if (row._id.status === "active") {
      accountsSummary.active += row.count;
      if (accountsSummary.byType[row._id.type] !== undefined) {
        accountsSummary.byType[row._id.type] += row.count;
      }
    }
  }

  let ledgerCreditPaise = 0;
  let ledgerDebitPaise = 0;
  let ledgerEntryCount = 0;
  for (const row of ledgerTotals) {
    ledgerEntryCount += row.count;
    if (row._id === "credit") ledgerCreditPaise = row.totalPaise;
    if (row._id === "debit") ledgerDebitPaise = row.totalPaise;
  }
  const netLedgerBalancePaise = ledgerCreditPaise - ledgerDebitPaise;

  const sumModeStats = (rows) => {
    let count = 0;
    let totalPaise = 0;
    const byCategory = {};
    for (const r of rows) {
      count += r.count;
      totalPaise += r.totalPaise;
      byCategory[r._id || "other"] = {
        count: r.count,
        ...toMoneyPair(r.totalPaise),
      };
    }
    return { count, ...toMoneyPair(totalPaise), byCategory };
  };

  let activeFdCount = 0;
  let activeFdPrincipalPaise = 0;
  let activeFdMaturityPaise = 0;
  for (const row of fdStats) {
    if (row._id === "active") {
      activeFdCount = row.count;
      activeFdPrincipalPaise = row.principalPaise;
      activeFdMaturityPaise = row.maturityPaise;
    }
  }

  let activeRdCount = 0;
  let rdCollectedPaise = 0;
  let activeRdMonthlyCommitmentPaise = 0;
  for (const rd of rdList) {
    if (rd.status === "active") {
      activeRdCount += 1;
      activeRdMonthlyCommitmentPaise += rd.monthlyInstallmentPaise || 0;
    }
    for (const inst of rd.installments || []) {
      if (inst.status === "paid") {
        rdCollectedPaise += inst.amountPaise || 0;
      }
    }
  }

  const loansByStatus = {};
  let disbursedPortfolioCount = 0;
  let disbursedPrincipalPaise = 0;
  let outstandingPrincipalPaise = 0;
  for (const row of loanStats) {
    loansByStatus[row._id] = {
      count: row.count,
      principal: toMoneyPair(row.principalPaise),
      outstanding: toMoneyPair(row.outstandingPaise),
    };
    if (row._id === "disbursed") {
      disbursedPortfolioCount = row.count;
      disbursedPrincipalPaise = row.principalPaise;
      outstandingPrincipalPaise = row.outstandingPaise;
    }
  }

  const rep = repaymentStats[0] || {
    count: 0,
    totalPaise: 0,
    principalPaidPaise: 0,
    interestPaidPaise: 0,
    penaltyPaidPaise: 0,
  };
  const overdue = overdueAgg[0] || {
    overdueInstallments: 0,
    overdueAmountPaise: 0,
    affectedLoans: [],
  };

  return {
    period: { fromDate: fromDate || null, toDate: toDate || null },
    customers: cust,
    accounts: accountsSummary,
    ledger: {
      entryCount: ledgerEntryCount,
      credits: toMoneyPair(ledgerCreditPaise),
      debits: toMoneyPair(ledgerDebitPaise),
      netCustomerHoldings: toMoneyPair(netLedgerBalancePaise),
    },
    cashflow: {
      deposits: sumModeStats(depositStats),
      withdrawals: sumModeStats(withdrawalStats),
      transfers: sumModeStats(transferStats),
    },
    pendingQueue: {
      deposits: pendingCounts[0],
      withdrawals: pendingCounts[1],
      transfers: pendingCounts[2],
      loanApplications: pendingCounts[3],
      reversals: pendingCounts[4] + pendingCounts[5] + pendingCounts[6],
      total:
        pendingCounts[0] +
        pendingCounts[1] +
        pendingCounts[2] +
        pendingCounts[3] +
        pendingCounts[4] +
        pendingCounts[5] +
        pendingCounts[6],
    },
    termDeposits: {
      activeFdCount,
      activeFdPrincipal: toMoneyPair(activeFdPrincipalPaise),
      activeFdMaturityValue: toMoneyPair(activeFdMaturityPaise),
      activeRdCount,
      activeRdMonthlyCommitment: toMoneyPair(activeRdMonthlyCommitmentPaise),
      rdTotalCollected: toMoneyPair(rdCollectedPaise),
    },
    loans: {
      byStatus: loansByStatus,
      activeDisbursedCount: disbursedPortfolioCount,
      disbursedPrincipal: toMoneyPair(disbursedPrincipalPaise),
      outstandingPrincipal: toMoneyPair(outstandingPrincipalPaise),
      repaymentsInPeriod: {
        count: rep.count,
        total: toMoneyPair(rep.totalPaise),
        principal: toMoneyPair(rep.principalPaidPaise),
        interest: toMoneyPair(rep.interestPaidPaise),
        penalty: toMoneyPair(rep.penaltyPaidPaise),
      },
      overdue: {
        affectedLoanCount: overdue.affectedLoans.length,
        overdueInstallments: overdue.overdueInstallments,
        overdueAmount: toMoneyPair(overdue.overdueAmountPaise),
      },
    },
    organization: {
      activeBranches: branchCount,
      activeStaff: activeStaffCount,
    },
  };
};

export const getTransactionReport = async ({
  fromDate,
  toDate,
  transactionType,
  status,
  page = 1,
  limit = 25,
  exportAll = false,
} = {}) => {
  const dateRange = buildDateRange(fromDate, toDate);
  const filter = {};
  if (dateRange) filter.createdAt = dateRange;
  if (transactionType?.trim()) filter.transactionType = transactionType.trim();
  if (status?.trim()) filter.status = status.trim();

  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 25));

  const query = Transaction.find(filter)
    .populate([
      {
        path: "fromAccount",
        select: "accountNumber accountType customer",
        populate: { path: "customer", select: "fullName customerCode" },
      },
      {
        path: "toAccount",
        select: "accountNumber accountType customer",
        populate: { path: "customer", select: "fullName customerCode" },
      },
      { path: "initiatedBy", select: "name employeeId" },
      { path: "approvedBy", select: "name employeeId" },
    ])
    .sort({ createdAt: -1 });

  if (!exportAll) {
    query.skip((safePage - 1) * safeLimit).limit(safeLimit);
  } else {
    query.limit(2000);
  }

  const [total, rows, summaryAgg] = await Promise.all([
    Transaction.countDocuments(filter),
    query.lean(),
    Transaction.aggregate([
      { $match: filter },
      {
        $group: {
          _id: { type: "$transactionType", status: "$status" },
          count: { $sum: 1 },
          totalPaise: { $sum: "$amountPaise" },
        },
      },
    ]),
  ]);

  return {
    rows,
    summary: summaryAgg.map((s) => ({
      transactionType: s._id.type,
      status: s._id.status,
      count: s.count,
      ...toMoneyPair(s.totalPaise),
    })),
    pagination: {
      total,
      page: safePage,
      limit: safeLimit,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
};

export const getTermDepositReport = async ({ fromDate, toDate, status } = {}) => {
  const dateRange = buildDateRange(fromDate, toDate);
  const filter = {};
  if (dateRange) filter.openedAt = dateRange;
  if (status?.trim()) filter.status = status.trim();

  const now = new Date();
  const next30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  const [fixedDeposits, recurringDeposits, upcomingFdMaturities] =
    await Promise.all([
      FixedDeposit.find(filter)
        .populate("customer", "fullName customerCode phone")
        .populate("account", "accountNumber")
        .sort({ openedAt: -1 })
        .limit(500)
        .lean(),
      RecurringDeposit.find(filter)
        .populate("customer", "fullName customerCode phone")
        .populate("account", "accountNumber")
        .sort({ openedAt: -1 })
        .limit(500)
        .lean(),
      FixedDeposit.countDocuments({
        status: "active",
        maturityDate: { $gte: now, $lte: next30Days },
      }),
    ]);

  const rdWithStats = recurringDeposits.map((rd) => {
    const paidInstallments = (rd.installments || []).filter(
      (i) => i.status === "paid"
    );
    const totalDepositedPaise = paidInstallments.reduce(
      (sum, i) => sum + (i.amountPaise || 0),
      0
    );
    return {
      ...rd,
      paidInstallmentsCount: paidInstallments.length,
      totalDepositedPaise,
      totalDeposited: paiseToRupees(totalDepositedPaise),
    };
  });

  return {
    fixedDeposits,
    recurringDeposits: rdWithStats,
    metrics: {
      totalFDs: fixedDeposits.length,
      totalRDs: recurringDeposits.length,
      upcomingFdMaturitiesNext30Days: upcomingFdMaturities,
    },
  };
};

export const getLoanPortfolioReport = async ({
  fromDate,
  toDate,
  loanType,
  status,
} = {}) => {
  const dateRange = buildDateRange(fromDate, toDate);
  const filter = {};
  if (dateRange) filter.createdAt = dateRange;
  if (loanType?.trim()) filter.loanType = loanType.trim();
  if (status?.trim()) filter.status = status.trim();

  const now = new Date();

  const [loans, byTypeAgg] = await Promise.all([
    Loan.find(filter)
      .populate("customer", "fullName customerCode phone")
      .populate("loanProduct", "productName productCode")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
    Loan.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$loanType",
          count: { $sum: 1 },
          principalPaise: { $sum: "$principalPaise" },
          outstandingPaise: { $sum: "$outstandingPrincipalPaise" },
          repaidPaise: { $sum: "$totalRepaidPaise" },
        },
      },
    ]),
  ]);

  const enrichedLoans = loans.map((loan) => {
    const overdueInstallments = (loan.emiSchedule || []).filter(
      (inst) =>
        inst.status === "overdue" ||
        (inst.status === "pending" && new Date(inst.dueDate) < now)
    );
    const overdueAmountPaise = overdueInstallments.reduce(
      (sum, inst) =>
        sum + Math.max(0, (inst.emiPaise || 0) - (inst.paidAmountPaise || 0)),
      0
    );
    return {
      _id: loan._id,
      loanNumber: loan.loanNumber,
      customer: loan.customer,
      loanProduct: loan.loanProduct,
      loanType: loan.loanType,
      status: loan.status,
      principalPaise: loan.principalPaise,
      principalAmount: loan.principalAmount,
      interestRate: loan.interestRate,
      tenureMonths: loan.tenureMonths,
      emiPaise: loan.emiPaise,
      emiAmount: loan.emiAmount,
      outstandingPrincipalPaise: loan.outstandingPrincipalPaise,
      outstandingPrincipal: loan.outstandingPrincipal,
      totalRepaidPaise: loan.totalRepaidPaise,
      totalRepaid: paiseToRupees(loan.totalRepaidPaise || 0),
      overdueInstallmentsCount: overdueInstallments.length,
      overdueAmountPaise,
      overdueAmount: paiseToRupees(overdueAmountPaise),
      createdAt: loan.createdAt,
      disbursedAt: loan.disbursedAt,
    };
  });

  return {
    loans: enrichedLoans,
    byType: byTypeAgg.map((b) => ({
      loanType: b._id,
      count: b.count,
      principal: toMoneyPair(b.principalPaise),
      outstanding: toMoneyPair(b.outstandingPaise),
      repaid: toMoneyPair(b.repaidPaise),
    })),
    overdueLoans: enrichedLoans.filter((l) => l.overdueInstallmentsCount > 0),
  };
};

export const getFinancialStatements = async ({ asOfDate } = {}) => {
  const trialBalance = await getTrialBalance({ asOfDate });

  const byCategory = {
    assets: [],
    liabilities: [],
    equity: [],
    income: [],
    expenses: [],
  };

  for (const row of trialBalance.rows) {
    if (byCategory[row.category]) {
      byCategory[row.category].push(row);
    }
  }

  const sumNetPaise = (rows) =>
    rows.reduce((sum, r) => sum + (r.netBalancePaise || 0), 0);

  const totalIncomePaise = sumNetPaise(byCategory.income);
  const totalExpensesPaise = sumNetPaise(byCategory.expenses);
  const netProfitPaise = totalIncomePaise - totalExpensesPaise;

  const totalAssetsPaise = sumNetPaise(byCategory.assets);
  const totalLiabilitiesPaise = sumNetPaise(byCategory.liabilities);
  const totalEquityPaise = sumNetPaise(byCategory.equity);
  const liabilitiesAndEquityTotalPaise =
    totalLiabilitiesPaise + totalEquityPaise + netProfitPaise;

  return {
    asOfDate: asOfDate || new Date().toISOString(),
    trialBalance,
    profitAndLoss: {
      income: byCategory.income,
      expenses: byCategory.expenses,
      totalIncomePaise,
      totalIncome: paiseToRupees(totalIncomePaise),
      totalExpensesPaise,
      totalExpenses: paiseToRupees(totalExpensesPaise),
      netProfitPaise,
      netProfit: paiseToRupees(netProfitPaise),
    },
    balanceSheet: {
      assets: byCategory.assets,
      liabilities: byCategory.liabilities,
      equity: byCategory.equity,
      totalAssetsPaise,
      totalAssets: paiseToRupees(totalAssetsPaise),
      totalLiabilitiesPaise,
      totalLiabilities: paiseToRupees(totalLiabilitiesPaise),
      totalEquityPaise,
      totalEquity: paiseToRupees(totalEquityPaise),
      currentPeriodEarningsPaise: netProfitPaise,
      currentPeriodEarnings: paiseToRupees(netProfitPaise),
      liabilitiesAndEquityTotalPaise,
      liabilitiesAndEquityTotal: paiseToRupees(liabilitiesAndEquityTotalPaise),
      isBalanced: totalAssetsPaise === liabilitiesAndEquityTotalPaise,
    },
  };
};

const round4 = (val) => Math.round((Number(val) || 0) * 10000) / 10000;

export const getSpreadAndMarginReport = async () => {
  await ensureDefaultTermDepositProducts(null);

  const [
    savingsProducts,
    tdProducts,
    loanProducts,
    accountBalancesAgg,
    activeFds,
    activeRds,
    activeLoans,
  ] = await Promise.all([
    SavingsProduct.find({ status: "active" })
      .sort({ accountType: -1, interestRate: 1, productCode: 1 })
      .lean(),
    TermDepositProduct.find({ status: "active" })
      .sort({ depositType: -1, tenureMonths: 1, productCode: 1 })
      .lean(),
    LoanProduct.find({ status: "active" }).sort({ productCode: 1 }).lean(),
    LedgerEntry.aggregate([
      {
        $group: {
          _id: "$account",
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
      { $match: { balancePaise: { $gt: 0 } } },
      {
        $lookup: {
          from: "cbs.accounts",
          localField: "_id",
          foreignField: "_id",
          as: "acc",
        },
      },
      { $unwind: "$acc" },
      {
        $match: {
          "acc.accountType": { $in: ["savings", "current"] },
          "acc.status": { $in: ["active", "inactive", "dormant", "frozen"] },
        },
      },
      {
        $group: {
          _id: {
            accountType: "$acc.accountType",
            savingsProduct: "$acc.savingsProduct",
          },
          totalBalancePaise: { $sum: "$balancePaise" },
          accountCount: { $sum: 1 },
        },
      },
    ]),
    FixedDeposit.find({ status: "active" })
      .select("principalPaise interestRate tenureMonths")
      .lean(),
    RecurringDeposit.find({ status: "active" })
      .select("interestRate tenureMonths installments")
      .lean(),
    Loan.find({ status: "disbursed" })
      .select(
        "loanType loanProduct principalPaise outstandingPrincipalPaise interestRate processingFeePercent"
      )
      .lean(),
  ]);

  const inputRows = [
    ...savingsProducts.map((sp) => {
      const interestPercent = Number(sp.interestRate || 0);
      const commissionPercent = Number(sp.agentCommissionPercent || 0);
      return {
        id: String(sp._id),
        source: "savings_product",
        productCode: sp.productCode,
        productName: sp.productName,
        category: sp.accountType === "current" ? "Current" : "Savings",
        tenureMonths: null,
        collection: 100,
        interestPercent,
        interestAmount: interestPercent,
        commissionPercent,
        totalCostPer100: round4(interestPercent + commissionPercent),
      };
    }),
    ...tdProducts.map((td) => {
      const interestPercent = Number(td.interestRate || 0);
      const commissionPercent = Number(td.agentCommissionPercent || 0);
      return {
        id: String(td._id),
        source: "term_deposit_product",
        productCode: td.productCode,
        productName: td.productName,
        category: td.depositType === "rd" ? "RD" : "FD",
        tenureMonths: td.tenureMonths,
        collection: 100,
        interestPercent,
        interestAmount: interestPercent,
        commissionPercent,
        totalCostPer100: round4(interestPercent + commissionPercent),
      };
    }),
  ];

  const inputCount = inputRows.length || 1;
  const totalInputInterest = inputRows.reduce((s, r) => s + r.interestAmount, 0);
  const totalInputCommission = inputRows.reduce((s, r) => s + r.commissionPercent, 0);
  const avgInputInterest = inputRows.length ? totalInputInterest / inputCount : 0;
  const avgInputCommission = inputRows.length ? totalInputCommission / inputCount : 0;
  const totalCostAcrossSchemes = totalInputInterest + totalInputCommission;
  const avgTotalCostPer100 = avgInputInterest + avgInputCommission;

  const outputRows = loanProducts.map((lp) => {
    const interestPercent = Number(lp.interestRate || 0);
    const commissionPercent = Number(lp.agentCommissionPercent || 0);
    const processingFeePercent = Number(lp.processingFeePercent || 0);
    const netInterestAfterCommission = interestPercent - commissionPercent;
    return {
      id: String(lp._id),
      productCode: lp.productCode,
      productName: lp.productName,
      loanType: lp.loanType,
      loanPaid: 100,
      interestPercent,
      interestAmount: interestPercent,
      commissionPercent,
      processingFeePercent,
      netInterestAfterCommission: round4(netInterestAfterCommission),
      totalYieldPer100: round4(netInterestAfterCommission + processingFeePercent),
    };
  });

  const outputCount = outputRows.length || 1;
  const totalOutputInterest = outputRows.reduce((s, r) => s + r.interestAmount, 0);
  const totalOutputCommission = outputRows.reduce((s, r) => s + r.commissionPercent, 0);
  const totalOutputProcessingFee = outputRows.reduce(
    (s, r) => s + r.processingFeePercent,
    0
  );
  const totalNetLoanInterest = totalOutputInterest - totalOutputCommission;
  const avgGrossInterest = outputRows.length ? totalOutputInterest / outputCount : 0;
  const avgOutputCommission = outputRows.length ? totalOutputCommission / outputCount : 0;
  const avgNetInterest = outputRows.length ? totalNetLoanInterest / outputCount : 0;
  const avgProcessingFee = outputRows.length ? totalOutputProcessingFee / outputCount : 0;
  const avgTotalYieldPer100 = avgNetInterest + avgProcessingFee;

  // Weighted Actual Portfolio Spread
  const savingsById = new Map(savingsProducts.map((s) => [String(s._id), s]));
  const defaultSavings =
    savingsProducts.find((s) => s.isDefault) ||
    savingsProducts.find((s) => s.accountType === "savings") ||
    null;
  const defaultCurrent = savingsProducts.find((s) => s.accountType === "current") || null;

  const depositBuckets = new Map();
  const addDepositBucket = (key, label, category, amountPaise, rate, comm) => {
    if (amountPaise <= 0) return;
    const prev = depositBuckets.get(key) || {
      key,
      label,
      category,
      balancePaise: 0,
      interestWeightedSum: 0,
      commissionWeightedSum: 0,
      count: 0,
    };
    prev.balancePaise += amountPaise;
    prev.interestWeightedSum += amountPaise * rate;
    prev.commissionWeightedSum += amountPaise * comm;
    prev.count += 1;
    depositBuckets.set(key, prev);
  };

  for (const row of accountBalancesAgg) {
    const prod =
      (row._id.savingsProduct && savingsById.get(String(row._id.savingsProduct))) ||
      (row._id.accountType === "current" ? defaultCurrent : defaultSavings);
    const label = prod ? `${prod.productCode} (${prod.productName})` : row._id.accountType;
    const rate = Number(prod?.interestRate || 0);
    const comm = Number(prod?.agentCommissionPercent || 0);
    addDepositBucket(
      `acc:${prod?._id || row._id.accountType}`,
      label,
      row._id.accountType === "current" ? "Current" : "Savings",
      row.totalBalancePaise,
      rate,
      comm
    );
  }

  const fdSchemeByTenure = new Map(
    tdProducts.filter((t) => t.depositType === "fd").map((t) => [t.tenureMonths, t])
  );
  for (const fd of activeFds) {
    const scheme = fdSchemeByTenure.get(fd.tenureMonths);
    const comm = Number(scheme?.agentCommissionPercent || 0);
    const label = scheme
      ? `${scheme.productCode} (${fd.tenureMonths}m)`
      : `FD (${fd.tenureMonths}m)`;
    addDepositBucket(
      `fd:${scheme?.productCode || fd.tenureMonths}`,
      label,
      "FD",
      fd.principalPaise || 0,
      Number(fd.interestRate || 0),
      comm
    );
  }

  const rdSchemeByTenure = new Map(
    tdProducts.filter((t) => t.depositType === "rd").map((t) => [t.tenureMonths, t])
  );
  for (const rd of activeRds) {
    const collectedPaise = (rd.installments || [])
      .filter((inst) => inst.status === "paid")
      .reduce((s, inst) => s + (inst.amountPaise || 0), 0);
    if (collectedPaise <= 0) continue;
    const scheme = rdSchemeByTenure.get(rd.tenureMonths);
    const comm = Number(scheme?.agentCommissionPercent || 0);
    const label = scheme
      ? `${scheme.productCode} (${rd.tenureMonths}m)`
      : `RD (${rd.tenureMonths}m)`;
    addDepositBucket(
      `rd:${scheme?.productCode || rd.tenureMonths}`,
      label,
      "RD",
      collectedPaise,
      Number(rd.interestRate || 0),
      comm
    );
  }

  const totalDepositsPaise = Array.from(depositBuckets.values()).reduce(
    (s, b) => s + b.balancePaise,
    0
  );
  const depositMix = Array.from(depositBuckets.values()).map((b) => {
    const interestRate = b.balancePaise ? b.interestWeightedSum / b.balancePaise : 0;
    const commissionPercent = b.balancePaise
      ? b.commissionWeightedSum / b.balancePaise
      : 0;
    return {
      key: b.key,
      label: b.label,
      category: b.category,
      balancePaise: b.balancePaise,
      balance: paiseToRupees(b.balancePaise),
      sharePercent: totalDepositsPaise
        ? round4((b.balancePaise / totalDepositsPaise) * 100)
        : 0,
      interestRate: round4(interestRate),
      commissionPercent: round4(commissionPercent),
      totalCostPercent: round4(interestRate + commissionPercent),
    };
  });

  const loanById = new Map(loanProducts.map((l) => [String(l._id), l]));
  const loanByType = new Map(loanProducts.map((l) => [l.loanType, l]));
  const loanBuckets = new Map();

  for (const loan of activeLoans) {
    const prod =
      (loan.loanProduct && loanById.get(String(loan.loanProduct))) ||
      loanByType.get(loan.loanType) ||
      null;
    const key = prod ? String(prod._id) : loan.loanType;
    const label = prod ? `${prod.productCode} (${prod.productName})` : loan.loanType;
    const weightPaise = loan.outstandingPrincipalPaise || loan.principalPaise || 0;
    const rate = Number(loan.interestRate || prod?.interestRate || 0);
    const comm = Number(prod?.agentCommissionPercent || 0);
    const fee = Number(loan.processingFeePercent ?? prod?.processingFeePercent ?? 0);

    const prev = loanBuckets.get(key) || {
      key,
      label,
      loanType: loan.loanType,
      count: 0,
      principalPaise: 0,
      outstandingPaise: 0,
      rateWeightedSum: 0,
      commWeightedSum: 0,
      feeWeightedSum: 0,
    };
    prev.count += 1;
    prev.principalPaise += loan.principalPaise || 0;
    prev.outstandingPaise += loan.outstandingPrincipalPaise || 0;
    prev.rateWeightedSum += weightPaise * rate;
    prev.commWeightedSum += weightPaise * comm;
    prev.feeWeightedSum += weightPaise * fee;
    loanBuckets.set(key, prev);
  }

  const totalLoansOutstandingPaise = Array.from(loanBuckets.values()).reduce(
    (s, b) => s + b.outstandingPaise,
    0
  );
  const totalLoansPrincipalPaise = Array.from(loanBuckets.values()).reduce(
    (s, b) => s + b.principalPaise,
    0
  );

  const loanMix = Array.from(loanBuckets.values()).map((b) => {
    const denom = b.outstandingPaise || b.principalPaise || 0;
    const interestRate = denom ? b.rateWeightedSum / denom : 0;
    const commissionPercent = denom ? b.commWeightedSum / denom : 0;
    const processingFeePercent = denom ? b.feeWeightedSum / denom : 0;
    return {
      key: b.key,
      label: b.label,
      loanType: b.loanType,
      count: b.count,
      principalPaise: b.principalPaise,
      principal: paiseToRupees(b.principalPaise),
      outstandingPaise: b.outstandingPaise,
      outstanding: paiseToRupees(b.outstandingPaise),
      sharePercent: totalLoansOutstandingPaise
        ? round4((b.outstandingPaise / totalLoansOutstandingPaise) * 100)
        : 0,
      interestRate: round4(interestRate),
      commissionPercent: round4(commissionPercent),
      processingFeePercent: round4(processingFeePercent),
      netYieldPercent: round4(interestRate - commissionPercent),
    };
  });

  const weightedDepInt = totalDepositsPaise
    ? depositMix.reduce((s, d) => s + d.balancePaise * d.interestRate, 0) /
      totalDepositsPaise
    : 0;
  const weightedDepComm = totalDepositsPaise
    ? depositMix.reduce((s, d) => s + d.balancePaise * d.commissionPercent, 0) /
      totalDepositsPaise
    : 0;
  const weightedCostOfFunds = weightedDepInt + weightedDepComm;

  const loanDenom = totalLoansOutstandingPaise || totalLoansPrincipalPaise;
  const weightedLoanGross = loanDenom
    ? loanMix.reduce(
        (s, l) => s + (l.outstandingPaise || l.principalPaise) * l.interestRate,
        0
      ) / loanDenom
    : 0;
  const weightedLoanComm = loanDenom
    ? loanMix.reduce(
        (s, l) => s + (l.outstandingPaise || l.principalPaise) * l.commissionPercent,
        0
      ) / loanDenom
    : 0;
  const weightedLoanFee = loanDenom
    ? loanMix.reduce(
        (s, l) =>
          s + (l.outstandingPaise || l.principalPaise) * l.processingFeePercent,
        0
      ) / loanDenom
    : 0;
  const weightedLoanNet = weightedLoanGross - weightedLoanComm;

  return {
    unitEconomics: {
      inputs: inputRows,
      inputSummary: {
        schemeCount: inputRows.length,
        totalCollection: inputRows.length * 100,
        totalInterestAmount: round4(totalInputInterest),
        avgInterestPercent: round4(avgInputInterest),
        totalCommission: round4(totalInputCommission),
        avgCommissionPercent: round4(avgInputCommission),
        totalCostAcrossSchemes: round4(totalCostAcrossSchemes),
        avgTotalCostPer100: round4(avgTotalCostPer100),
      },
      outputs: outputRows,
      outputSummary: {
        productCount: outputRows.length,
        totalLoanPaid: outputRows.length * 100,
        totalInterestAmount: round4(totalOutputInterest),
        avgGrossInterestPercent: round4(avgGrossInterest),
        totalCommission: round4(totalOutputCommission),
        avgCommissionPercent: round4(avgOutputCommission),
        totalNetInterest: round4(totalNetLoanInterest),
        avgNetInterestPercent: round4(avgNetInterest),
        totalProcessingFee: round4(totalOutputProcessingFee),
        avgProcessingFeePercent: round4(avgProcessingFee),
        avgTotalYieldPer100: round4(avgTotalYieldPer100),
      },
      spread: {
        interestOnlySpreadPercent: round4(avgNetInterest - avgTotalCostPer100),
        totalSpreadWithFeesPercent: round4(avgTotalYieldPer100 - avgTotalCostPer100),
      },
    },
    actualPortfolio: {
      depositMix,
      loanMix,
      summary: {
        totalDepositsPaise,
        totalDeposits: paiseToRupees(totalDepositsPaise),
        totalLoansPrincipalPaise,
        totalLoansPrincipal: paiseToRupees(totalLoansPrincipalPaise),
        totalLoansOutstandingPaise,
        totalLoansOutstanding: paiseToRupees(totalLoansOutstandingPaise),
        creditDepositRatioPercent: totalDepositsPaise
          ? round4((totalLoansOutstandingPaise / totalDepositsPaise) * 100)
          : 0,
        weightedDepositInterestPercent: round4(weightedDepInt),
        weightedDepositCommissionPercent: round4(weightedDepComm),
        weightedTotalCostOfFundsPercent: round4(weightedCostOfFunds),
        weightedLoanGrossYieldPercent: round4(weightedLoanGross),
        weightedLoanCommissionPercent: round4(weightedLoanComm),
        weightedLoanProcessingFeePercent: round4(weightedLoanFee),
        weightedLoanNetYieldPercent: round4(weightedLoanNet),
        weightedSpreadInterestOnlyPercent: round4(
          weightedLoanNet - weightedCostOfFunds
        ),
        weightedSpreadWithFeesPercent: round4(
          weightedLoanNet + weightedLoanFee - weightedCostOfFunds
        ),
      },
    },
  };
};
