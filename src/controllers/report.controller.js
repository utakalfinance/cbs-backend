import {
  getExecutiveSummary,
  getFinancialStatements,
  getLoanPortfolioReport,
  getSpreadAndMarginReport,
  getTermDepositReport,
  getTransactionReport,
} from "../services/report.service.js";
import { paiseToRupees } from "../utils/money.js";

const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
};

const toCsv = (headers, rows) => {
  const headerLine = headers.map(escapeCsvCell).join(",");
  const bodyLines = rows.map((row) => row.map(escapeCsvCell).join(","));
  return [headerLine, ...bodyLines].join("\n");
};

const handleReportError = (res, error, fallbackMessage) => {
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || fallbackMessage,
  });
};

export const getSummaryReport = async (req, res) => {
  try {
    const { fromDate, toDate } = req.query;
    const data = await getExecutiveSummary({ fromDate, toDate });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(res, error, "Failed to generate summary report");
  }
};

export const getTransactionsReport = async (req, res) => {
  try {
    const { fromDate, toDate, transactionType, status, page, limit } =
      req.query;
    const data = await getTransactionReport({
      fromDate,
      toDate,
      transactionType,
      status,
      page,
      limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(
      res,
      error,
      "Failed to generate transaction report"
    );
  }
};

export const getTermDepositsReport = async (req, res) => {
  try {
    const { fromDate, toDate, status } = req.query;
    const data = await getTermDepositReport({ fromDate, toDate, status });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(
      res,
      error,
      "Failed to generate term deposit report"
    );
  }
};

export const getLoansReport = async (req, res) => {
  try {
    const { fromDate, toDate, loanType, status } = req.query;
    const data = await getLoanPortfolioReport({
      fromDate,
      toDate,
      loanType,
      status,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(
      res,
      error,
      "Failed to generate loan portfolio report"
    );
  }
};

export const getFinancialStatementsReport = async (req, res) => {
  try {
    const { asOfDate } = req.query;
    const data = await getFinancialStatements({ asOfDate });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(
      res,
      error,
      "Failed to generate financial statements"
    );
  }
};

export const getSpreadMarginReport = async (req, res) => {
  try {
    const data = await getSpreadAndMarginReport();
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleReportError(
      res,
      error,
      "Failed to generate spread and margin report"
    );
  }
};

export const exportReportCsv = async (req, res) => {
  try {
    const { reportType } = req.params;
    const { fromDate, toDate, transactionType, status, loanType, asOfDate } =
      req.query;

    let csvContent = "";

    if (reportType === "transactions") {
      const report = await getTransactionReport({
        fromDate,
        toDate,
        transactionType,
        status,
        exportAll: true,
      });

      csvContent = toCsv(
        [
          "Reference Number",
          "Type",
          "From Account",
          "To Account",
          "Amount (INR)",
          "Status",
          "Description",
          "Initiated By",
          "Approved By",
          "Created At",
        ],
        report.rows.map((tx) => [
          tx.referenceNumber,
          tx.transactionType,
          tx.fromAccount?.accountNumber || "-",
          tx.toAccount?.accountNumber || "-",
          paiseToRupees(tx.amountPaise || 0).toFixed(2),
          tx.status,
          tx.description || "",
          tx.initiatedBy?.name || "-",
          tx.approvedBy?.name || "-",
          tx.createdAt ? new Date(tx.createdAt).toISOString() : "",
        ])
      );
    } else if (reportType === "loans") {
      const report = await getLoanPortfolioReport({
        fromDate,
        toDate,
        loanType,
        status,
      });

      csvContent = toCsv(
        [
          "Loan Number",
          "Customer Name",
          "Customer Code",
          "Loan Type",
          "Product",
          "Status",
          "Principal (INR)",
          "Interest Rate (%)",
          "Tenure (Months)",
          "EMI (INR)",
          "Outstanding Principal (INR)",
          "Total Repaid (INR)",
          "Overdue Installments",
          "Overdue Amount (INR)",
        ],
        report.loans.map((loan) => [
          loan.loanNumber,
          loan.customer?.fullName || "-",
          loan.customer?.customerCode || "-",
          loan.loanType,
          loan.loanProduct?.productName || "-",
          loan.status,
          paiseToRupees(loan.principalPaise || 0).toFixed(2),
          loan.interestRate,
          loan.tenureMonths,
          paiseToRupees(loan.emiPaise || 0).toFixed(2),
          paiseToRupees(loan.outstandingPrincipalPaise || 0).toFixed(2),
          paiseToRupees(loan.totalRepaidPaise || 0).toFixed(2),
          loan.overdueInstallmentsCount,
          paiseToRupees(loan.overdueAmountPaise || 0).toFixed(2),
        ])
      );
    } else if (reportType === "term-deposits") {
      const report = await getTermDepositReport({ fromDate, toDate, status });
      const rows = [
        ...report.fixedDeposits.map((fd) => [
          "FD",
          fd.fdNumber,
          fd.customer?.fullName || "-",
          fd.customer?.customerCode || "-",
          fd.account?.accountNumber || "-",
          fd.status,
          paiseToRupees(fd.principalPaise || 0).toFixed(2),
          fd.interestRate,
          fd.tenureMonths,
          paiseToRupees(fd.maturityAmountPaise || 0).toFixed(2),
          fd.maturityDate ? new Date(fd.maturityDate).toISOString().slice(0, 10) : "",
        ]),
        ...report.recurringDeposits.map((rd) => [
          "RD",
          rd.rdNumber,
          rd.customer?.fullName || "-",
          rd.customer?.customerCode || "-",
          rd.account?.accountNumber || "-",
          rd.status,
          paiseToRupees(rd.monthlyInstallmentPaise || 0).toFixed(2),
          rd.interestRate,
          rd.tenureMonths,
          paiseToRupees(rd.maturityAmountPaise || 0).toFixed(2),
          rd.maturityDate ? new Date(rd.maturityDate).toISOString().slice(0, 10) : "",
        ]),
      ];

      csvContent = toCsv(
        [
          "Scheme Type",
          "Account / Certificate No",
          "Customer Name",
          "Customer Code",
          "Linked Account",
          "Status",
          "Principal / Monthly Installment (INR)",
          "Interest Rate (%)",
          "Tenure (Months)",
          "Maturity Amount (INR)",
          "Maturity Date",
        ],
        rows
      );
    } else if (reportType === "trial-balance") {
      const report = await getFinancialStatements({ asOfDate });
      csvContent = toCsv(
        [
          "Account Code",
          "Account Name",
          "Category",
          "Normal Balance",
          "Debit (INR)",
          "Credit (INR)",
          "Net Balance (INR)",
        ],
        report.trialBalance.rows.map((row) => [
          row.accountCode,
          row.accountName,
          row.category,
          row.normalBalance,
          row.debit.toFixed(2),
          row.credit.toFixed(2),
          row.netBalance.toFixed(2),
        ])
      );
    } else if (reportType === "spread-margin") {
      const report = await getSpreadAndMarginReport();
      const rows = [
        ...report.unitEconomics.inputs.map((r) => [
          "INPUT (Deposit)",
          r.productCode,
          r.productName,
          r.category,
          "100.00",
          r.interestPercent.toFixed(2),
          r.commissionPercent.toFixed(2),
          "0.00",
          r.totalCostPer100.toFixed(2),
        ]),
        ...report.unitEconomics.outputs.map((r) => [
          "OUTPUT (Loan)",
          r.productCode,
          r.productName,
          r.loanType,
          "100.00",
          r.interestPercent.toFixed(2),
          r.commissionPercent.toFixed(2),
          r.processingFeePercent.toFixed(2),
          r.totalYieldPer100.toFixed(2),
        ]),
      ];

      csvContent = toCsv(
        [
          "Side",
          "Code",
          "Product Name",
          "Category",
          "Base (INR)",
          "Interest %",
          "Commission %",
          "Processing Fee %",
          "Net Cost / Yield per 100 (INR)",
        ],
        rows
      );
    } else {
      return res.status(400).json({
        success: false,
        message:
          "Unsupported reportType. Use transactions, loans, term-deposits, trial-balance, or spread-margin",
      });
    }

    const dateTag = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="nidhi-${reportType}-${dateTag}.csv"`
    );
    return res.status(200).send(csvContent);
  } catch (error) {
    return handleReportError(res, error, "Failed to export report");
  }
};
