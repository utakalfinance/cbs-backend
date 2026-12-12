import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Transaction from "../models/Transaction.js";
import { buildDateRange, toMoneyPair } from "./reportHelpers.service.js";
import { paiseToRupees } from "../utils/money.js";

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
