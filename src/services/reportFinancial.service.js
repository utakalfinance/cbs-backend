import { getTrialBalance } from "./gl.service.js";
import { paiseToRupees } from "../utils/money.js";

const sumNetPaise = (rows) =>
  rows.reduce((sum, r) => sum + (r.netBalancePaise || 0), 0);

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
