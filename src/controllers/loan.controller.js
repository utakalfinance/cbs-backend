import { handleLoanError } from "../services/loanHelpers.service.js";
import {
  applyLoanApplication,
  decideLoanApplication,
  disburseApprovedLoan,
  fetchLoanById,
  fetchLoanDocFile,
  listLoans,
  uploadLoanDoc,
  verifyLoanDoc,
} from "../services/loanOrigination.service.js";
import {
  applyForeclosure,
  applyPartPrepayment,
  buildForeclosureQuote,
  executeManualLoanEod,
  listLoanRepayments,
  markOverdueEmis,
  repayEmiInstallment,
  updateAutoDebitSetting,
} from "../services/loanServicing.service.js";

export const applyForLoan = async (req, res) => {
  try {
    const populated = await applyLoanApplication({
      body: req.body,
      user: req.user,
    });

    return res.status(201).json({
      success: true,
      message: "Loan application submitted successfully",
      data: populated,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Apply loan error:",
      fallbackMessage: "Failed to submit loan application",
      unexpectedStatus: 400,
      useErrorMessage: true,
    });
  }
};

export const getLoans = async (req, res) => {
  try {
    const result = await listLoans({ query: req.query });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Get loans error:",
      fallbackMessage: "Failed to fetch loans",
    });
  }
};

export const getLoanById = async (req, res) => {
  try {
    const loan = await fetchLoanById(req.params.id);
    return res.status(200).json({ success: true, data: loan });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Get loan error:",
      fallbackMessage: "Failed to fetch loan",
    });
  }
};

export const verifyLoanDocument = async (req, res) => {
  try {
    const populated = await verifyLoanDoc({
      id: req.params.id,
      index: req.body?.index,
      docId: req.body?.docId,
    });
    return res.status(200).json({ success: true, data: populated });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Verify document error:",
      fallbackMessage: "Failed to verify document",
    });
  }
};

export const uploadLoanDocument = async (req, res) => {
  try {
    const populated = await uploadLoanDoc({
      id: req.params.id,
      body: req.body,
      userId: req.user._id,
    });
    return res.status(201).json({
      success: true,
      message: "Loan document encrypted and uploaded",
      data: populated,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Upload loan document error:",
      fallbackMessage: "Failed to upload loan document",
      unexpectedStatus: 400,
      useErrorMessage: true,
    });
  }
};

export const getLoanDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    const { loan, doc, fileBuf } = await fetchLoanDocFile({ id, docId });

    res.locals.auditRead = true;
    res.locals.auditMetadata = {
      loanNumber: loan.loanNumber,
      docId,
      documentType: doc.documentType,
    };

    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${doc.fileName || "loan-document"}"`
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(fileBuf);
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Get loan document error:",
      fallbackMessage: "Stored loan document could not be retrieved",
      unexpectedStatus: 404,
    });
  }
};

export const approveLoan = async (req, res) => {
  try {
    const loan = await decideLoanApplication({
      id: req.params.id,
      decision: "approved",
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      message: "Loan approved successfully",
      data: loan,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Approve loan error:",
      fallbackMessage: "Failed to approve loan",
    });
  }
};

export const rejectLoan = async (req, res) => {
  try {
    const loan = await decideLoanApplication({
      id: req.params.id,
      decision: "rejected",
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      message: "Loan rejected successfully",
      data: loan,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Reject loan error:",
      fallbackMessage: "Failed to reject loan",
    });
  }
};

export const disburseLoan = async (req, res) => {
  try {
    const populated = await disburseApprovedLoan({
      id: req.params.id,
      disbursementAccountId: req.body?.disbursementAccountId,
      userId: req.user._id,
    });
    return res.status(200).json({
      success: true,
      message: "Loan disbursed and posted to ledger",
      data: populated,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Disburse loan error:",
      fallbackMessage: "Failed to disburse loan",
    });
  }
};

export const markOverdueInstallments = async (req, res) => {
  try {
    const { updatedCount, data } = await markOverdueEmis({
      id: req.params.id,
      installmentNumber: req.body?.installmentNumber,
    });
    return res.status(200).json({
      success: true,
      message: `Updated ${updatedCount} overdue installment(s)`,
      data,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Mark overdue error:",
      fallbackMessage: "Failed to update overdue EMIs",
    });
  }
};

export const repayLoanInstallment = async (req, res) => {
  try {
    const { installmentNumber, paymentMode = "cash", idempotencyKey } =
      req.body || {};
    const result = await repayEmiInstallment({
      id: req.params.id,
      installmentNumber,
      paymentMode,
      idempotencyHeader: req.get("Idempotency-Key"),
      idempotencyBody: idempotencyKey,
      userId: req.user._id,
    });

    return res.status(result.statusCode).json({
      success: true,
      ...(result.idempotentReplay ? { idempotentReplay: true } : {}),
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Repay loan error:",
      fallbackMessage: "Failed to process loan repayment",
    });
  }
};

export const getLoanRepayments = async (req, res) => {
  try {
    const repayments = await listLoanRepayments(req.params.id);
    return res.status(200).json({ success: true, data: repayments });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Get loan repayments error:",
      fallbackMessage: "Failed to fetch repayments",
    });
  }
};

export const getForeclosureQuote = async (req, res) => {
  try {
    const quote = await buildForeclosureQuote({
      id: req.params.id,
      waiveFeeQuery: req.query.waiveFee,
      userRole: req.user?.role,
    });
    return res.status(200).json({ success: true, data: quote });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Foreclosure quote error:",
      fallbackMessage: "Failed to calculate foreclosure quote",
    });
  }
};

export const partPrepayLoan = async (req, res) => {
  try {
    const {
      amount,
      paymentMode = "cash",
      mode = "reduce_tenure",
      idempotencyKey,
    } = req.body || {};
    const result = await applyPartPrepayment({
      id: req.params.id,
      amount,
      paymentMode,
      mode,
      idempotencyHeader: req.get("Idempotency-Key"),
      idempotencyBody: idempotencyKey,
      userId: req.user._id,
    });

    return res.status(result.statusCode).json({
      success: true,
      ...(result.idempotentReplay ? { idempotentReplay: true } : {}),
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Part-prepay loan error:",
      fallbackMessage: "Failed to process part-prepayment",
      useErrorMessage: true,
    });
  }
};

export const forecloseLoan = async (req, res) => {
  try {
    const { paymentMode = "cash", waiveFee = false, idempotencyKey } =
      req.body || {};
    const result = await applyForeclosure({
      id: req.params.id,
      paymentMode,
      waiveFee,
      idempotencyHeader: req.get("Idempotency-Key"),
      idempotencyBody: idempotencyKey,
      user: req.user,
    });

    return res.status(result.statusCode).json({
      success: true,
      ...(result.idempotentReplay ? { idempotentReplay: true } : {}),
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Foreclose loan error:",
      fallbackMessage: "Failed to foreclose loan",
    });
  }
};

export const toggleLoanAutoDebit = async (req, res) => {
  try {
    const { nextEnabled, data } = await updateAutoDebitSetting({
      id: req.params.id,
      enabled: req.body?.enabled,
    });
    return res.status(200).json({
      success: true,
      message: nextEnabled
        ? "Standing Instruction (SI) Auto-Debit enabled"
        : "Standing Instruction (SI) Auto-Debit paused",
      data,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Toggle auto-debit error:",
      fallbackMessage: "Failed to update Standing Instruction setting",
    });
  }
};

export const triggerLoanEod = async (req, res) => {
  try {
    const result = await executeManualLoanEod(req.user._id);
    return res.status(200).json({
      success: true,
      message: `Loan EOD complete: ${result.autoDebitsSucceeded} SI auto-debit(s), ${result.overdueInstallmentsMarked} newly overdue, ${result.npaLoans} NPA.`,
      data: result,
    });
  } catch (error) {
    return handleLoanError(res, error, {
      logLabel: "Trigger loan EOD error:",
      fallbackMessage: "Failed to run Loan EOD job",
    });
  }
};
