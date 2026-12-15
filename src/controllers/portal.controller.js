import { handleServiceError } from "../services/makerChecker.service.js";
import {
  buildPortalAccountStatementPdf,
  buildPortalFdCertificatePdf,
  buildPortalLoanSchedulePdf,
  buildPortalRdStatementPdf,
  createPortalBeneficiaryForUser,
  fetchPortalAccountStatement,
  fetchPortalBeneficiaries,
  fetchPortalLoans,
  fetchPortalOverview,
  fetchPortalTermDeposits,
  fetchPortalTransfers,
  togglePortalBeneficiaryStatusForUser,
  validateAndResolvePortalTransfer,
} from "../services/portal.service.js";
import { createTransfer } from "./transfer.controller.js";

export const getPortalOverview = async (req, res) => {
  try {
    const data = await fetchPortalOverview(req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal overview error:",
      fallbackMessage: "Failed to load customer portal overview",
      useErrorMessage: true,
    });
  }
};

export const getPortalAccountStatement = async (req, res) => {
  try {
    const data = await fetchPortalAccountStatement({
      user: req.user,
      accountId: req.params.accountId,
      query: req.query,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal account statement error:",
      fallbackMessage: "Failed to load account statement",
      useErrorMessage: true,
    });
  }
};

export const getPortalAccountStatementPdf = async (req, res) => {
  try {
    const { buffer, fileName, accountNumber, entryCount } =
      await buildPortalAccountStatementPdf({
        user: req.user,
        accountId: req.params.accountId,
        query: req.query,
      });

    res.locals.auditMetadata = {
      action: "PORTAL_STATEMENT_PDF_DOWNLOADED",
      accountNumber,
      entryCount,
    };

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"`
    );
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(buffer);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal statement PDF error:",
      fallbackMessage: "Failed to generate password-protected statement PDF",
      useErrorMessage: true,
    });
  }
};

export const getPortalTermDeposits = async (req, res) => {
  try {
    const data = await fetchPortalTermDeposits(req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal term deposits error:",
      fallbackMessage: "Failed to load term deposits",
      useErrorMessage: true,
    });
  }
};

export const getPortalLoans = async (req, res) => {
  try {
    const data = await fetchPortalLoans(req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal loans error:",
      fallbackMessage: "Failed to load customer loans",
      useErrorMessage: true,
    });
  }
};

export const getPortalFdPdf = async (req, res) => {
  try {
    const { buffer, fileName, refNumber } = await buildPortalFdCertificatePdf({
      user: req.user,
      fdId: req.params.id,
    });
    res.locals.auditMetadata = {
      action: "PORTAL_FD_CERTIFICATE_PDF_DOWNLOADED",
      fdNumber: refNumber,
    };
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(buffer);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal FD PDF error:",
      fallbackMessage: "Failed to generate FD certificate PDF",
      useErrorMessage: true,
    });
  }
};

export const getPortalRdPdf = async (req, res) => {
  try {
    const { buffer, fileName, refNumber } = await buildPortalRdStatementPdf({
      user: req.user,
      rdId: req.params.id,
    });
    res.locals.auditMetadata = {
      action: "PORTAL_RD_STATEMENT_PDF_DOWNLOADED",
      rdNumber: refNumber,
    };
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(buffer);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal RD PDF error:",
      fallbackMessage: "Failed to generate RD statement PDF",
      useErrorMessage: true,
    });
  }
};

export const getPortalLoanSchedulePdf = async (req, res) => {
  try {
    const { buffer, fileName, refNumber } = await buildPortalLoanSchedulePdf({
      user: req.user,
      loanId: req.params.id,
    });
    res.locals.auditMetadata = {
      action: "PORTAL_LOAN_SCHEDULE_PDF_DOWNLOADED",
      loanNumber: refNumber,
    };
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(buffer);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal loan schedule PDF error:",
      fallbackMessage: "Failed to generate loan schedule PDF",
      useErrorMessage: true,
    });
  }
};

export const getPortalBeneficiaries = async (req, res) => {
  try {
    const data = await fetchPortalBeneficiaries(req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal beneficiaries error:",
      fallbackMessage: "Failed to load beneficiaries",
      useErrorMessage: true,
    });
  }
};

export const createPortalBeneficiary = async (req, res) => {
  try {
    const populated = await createPortalBeneficiaryForUser({
      user: req.user,
      body: req.body,
    });
    return res.status(201).json({
      success: true,
      message: "Beneficiary added successfully",
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create portal beneficiary error:",
      fallbackMessage: "Failed to add beneficiary",
      useErrorMessage: true,
    });
  }
};

export const togglePortalBeneficiaryStatus = async (req, res) => {
  try {
    const beneficiary = await togglePortalBeneficiaryStatusForUser({
      user: req.user,
      id: req.params.id,
    });
    return res.status(200).json({
      success: true,
      message: `Beneficiary marked ${beneficiary.status}`,
      data: beneficiary,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Toggle portal beneficiary error:",
      fallbackMessage: "Failed to update beneficiary",
      useErrorMessage: true,
    });
  }
};

export const getPortalTransfers = async (req, res) => {
  try {
    const data = await fetchPortalTransfers(req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Get portal transfers error:",
      fallbackMessage: "Failed to load transfers",
      useErrorMessage: true,
    });
  }
};

export const createPortalTransfer = async (req, res) => {
  try {
    await validateAndResolvePortalTransfer({
      user: req.user,
      body: req.body,
    });
    return createTransfer(req, res);
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Create portal transfer error:",
      fallbackMessage: "Failed to submit transfer request",
      useErrorMessage: true,
    });
  }
};
