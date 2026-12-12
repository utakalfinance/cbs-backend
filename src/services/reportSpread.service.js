import FixedDeposit from "../models/FixedDeposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import LoanProduct from "../models/LoanProduct.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import SavingsProduct from "../models/SavingsProduct.js";
import TermDepositProduct from "../models/TermDepositProduct.js";
import { ensureDefaultTermDepositProducts } from "../controllers/termDepositProduct.controller.js";
import { round4 } from "./reportHelpers.service.js";
import { paiseToRupees } from "../utils/money.js";

const buildUnitEconomics = ({ savingsProducts, tdProducts, loanProducts }) => {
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

  return {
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
  };
};

const buildActualPortfolio = ({
  savingsProducts,
  tdProducts,
  loanProducts,
  accountBalancesAgg,
  activeFds,
  activeRds,
  activeLoans,
}) => {
  const savingsById = new Map(savingsProducts.map((s) => [String(s._id), s]));
  const defaultSavings =
    savingsProducts.find((s) => s.isDefault) ||
    savingsProducts.find((s) => s.accountType === "savings") ||
    null;
  const defaultCurrent =
    savingsProducts.find((s) => s.accountType === "current") || null;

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
  };
};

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

  return {
    unitEconomics: buildUnitEconomics({
      savingsProducts,
      tdProducts,
      loanProducts,
    }),
    actualPortfolio: buildActualPortfolio({
      savingsProducts,
      tdProducts,
      loanProducts,
      accountBalancesAgg,
      activeFds,
      activeRds,
      activeLoans,
    }),
  };
};
