import Account from "../models/Account.js";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import Employee from "../models/Employee.js";
import FixedDeposit from "../models/FixedDeposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Transfer from "../models/Transfer.js";
import Withdrawal from "../models/Withdrawal.js";
import { buildDateRange, toMoneyPair } from "./reportHelpers.service.js";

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
