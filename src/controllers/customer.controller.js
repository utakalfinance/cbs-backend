import {
  assertUniqueCustomerIdentifiers,
  formatCustomerSafe,
  generateTemporaryPortalPassword,
  handleCustomerError,
  populateCustomerQuery,
  validateCurrentAddressAndProof,
  validateCustomerTypeAndAge,
} from "../services/customerHelpers.service.js";
import {
  checkDuplicateCustomerIdentifiers,
  createCustomerProfile,
  fetchCustomer360Summary,
  fetchCustomerById,
  listCustomersForUser,
  unmaskCustomerPiiData,
  updateCustomerProfile,
} from "../services/customerCore.service.js";
import {
  activateMembershipForCustomer,
  changeCustomerKycStatus,
  changeCustomerLifecycleStatus,
  deactivateCustomerProfile,
  decideCustomerOnboarding,
  fetchCustomerKycDocFile,
  provisionPortalAccessForCustomer,
  removeCustomerKycDoc,
  reviewKycDoc,
  setCustomerPortalStatus,
  transferCustomerToBranch,
  uploadKycDocumentForCustomer,
} from "../services/customerLifecycle.service.js";

export {
  assertUniqueCustomerIdentifiers,
  formatCustomerSafe,
  generateTemporaryPortalPassword,
  populateCustomerQuery,
  validateCurrentAddressAndProof,
  validateCustomerTypeAndAge,
};

// PRE-CHECK DUPLICATE IDENTIFIERS BEFORE SUBMITTING FORM
export const checkDuplicateCustomer = async (req, res) => {
  try {
    const result = await checkDuplicateCustomerIdentifiers(req.body || {});
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to check duplicate customer identifiers.",
    });
  }
};

// CREATE CUSTOMER (STARTS IN PENDING_APPROVAL FOR MAKER-CHECKER)
export const createCustomer = async (req, res) => {
  try {
    const data = await createCustomerProfile({
      body: req.body,
      user: req.user,
    });

    return res.status(201).json({
      success: true,
      message: "Customer onboarded and queued for checker approval.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Create customer error:",
      fallbackMessage: "Failed to create customer.",
    });
  }
};

// GET ALL CUSTOMERS (BRANCH-SCOPED FOR BRANCH STAFF)
export const getCustomers = async (req, res) => {
  try {
    const result = await listCustomersForUser({
      query: req.query,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Get customers error:",
      fallbackMessage: "Failed to load customers.",
    });
  }
};

// GET CUSTOMER BY ID (READ-AUDITED & BRANCH-SCOPED)
export const getCustomerById = async (req, res) => {
  try {
    const data = await fetchCustomerById({
      id: req.params.id,
      user: req.user,
    });

    res.locals.auditRead = true;
    res.locals.auditMetadata = { customerCode: data.customerCode };

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Get customer by ID error:",
      fallbackMessage: "Failed to load customer.",
    });
  }
};

// CUSTOMER 360 SUMMARY (ACCOUNTS, TERM DEPOSITS, LOANS, KYC HISTORY)
export const getCustomer360Summary = async (req, res) => {
  try {
    const data = await fetchCustomer360Summary({
      id: req.params.id,
      user: req.user,
    });

    res.locals.auditRead = true;
    res.locals.auditMetadata = {
      customerCode: data.customer.customerCode,
      view: "customer_360",
    };

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Get customer 360 summary error:",
      fallbackMessage: "Failed to load customer 360 summary.",
    });
  }
};

// AUDITED PII UNMASK (FOR AUTHORIZED ROLES WITH REASON)
export const unmaskCustomerPii = async (req, res) => {
  try {
    const { auditMetadata, data } = await unmaskCustomerPiiData({
      id: req.params.id,
      reasonInput: req.body?.reason,
      user: req.user,
    });

    res.locals.auditMetadata = auditMetadata;

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Unmask customer PII error:",
      fallbackMessage: "Failed to unmask customer PII.",
    });
  }
};

// APPROVE CUSTOMER ONBOARDING (MAKER-CHECKER)
export const approveCustomerOnboarding = async (req, res) => {
  try {
    const data = await decideCustomerOnboarding({
      id: req.params.id,
      decision: "approved",
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Customer onboarding approved and activated.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Approve customer onboarding error:",
      fallbackMessage: "Failed to approve customer onboarding.",
    });
  }
};

// REJECT CUSTOMER ONBOARDING (MAKER-CHECKER WITH MANDATORY REASON)
export const rejectCustomerOnboarding = async (req, res) => {
  try {
    const data = await decideCustomerOnboarding({
      id: req.params.id,
      decision: "rejected",
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Customer onboarding rejected.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Reject customer onboarding error:",
      fallbackMessage: "Failed to reject customer onboarding.",
    });
  }
};

// UPDATE CUSTOMER
export const updateCustomer = async (req, res) => {
  try {
    const { kycWasReset, auditMetadata, data } = await updateCustomerProfile({
      id: req.params.id,
      body: req.body,
      user: req.user,
    });

    res.locals.auditMetadata = auditMetadata;

    return res.status(200).json({
      success: true,
      message: kycWasReset
        ? "Customer updated. KYC status reset to pending for re-verification."
        : "Customer updated successfully.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Update customer error:",
      fallbackMessage: "Failed to update customer.",
    });
  }
};

// UPLOAD ENCRYPTED KYC DOCUMENT PROOF
export const uploadCustomerKycDocument = async (req, res) => {
  try {
    const { auditMetadata, data } = await uploadKycDocumentForCustomer({
      id: req.params.id,
      body: req.body,
      user: req.user,
    });

    res.locals.auditMetadata = auditMetadata;

    return res.status(201).json({
      success: true,
      message: "KYC document encrypted and uploaded.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      unexpectedStatus: 400,
      useErrorMessage: true,
      fallbackMessage: "Failed to upload KYC document.",
    });
  }
};

// STREAM / DOWNLOAD ENCRYPTED KYC DOCUMENT (READ-AUDITED)
export const getCustomerKycDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    const { customer, doc, fileBuf } = await fetchCustomerKycDocFile({
      id,
      docId,
      user: req.user,
    });

    res.locals.auditRead = true;
    res.locals.auditMetadata = {
      customerCode: customer.customerCode,
      docId,
      docType: doc.docType,
    };

    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${doc.fileName || "document"}"`
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(fileBuf);
  } catch (error) {
    return handleCustomerError(res, error, {
      unexpectedStatus: 404,
      fallbackMessage: "Stored KYC document could not be retrieved.",
    });
  }
};

// DELETE KYC DOCUMENT
export const deleteCustomerKycDocument = async (req, res) => {
  try {
    const data = await removeCustomerKycDoc({
      id: req.params.id,
      docId: req.params.docId,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "KYC document removed.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Delete KYC document error:",
      fallbackMessage: "Failed to remove KYC document.",
    });
  }
};

// REVIEW INDIVIDUAL KYC DOCUMENT (VERIFY / REJECT WITH MAKER-CHECKER)
export const reviewCustomerKycDocument = async (req, res) => {
  try {
    const { reviewStatus, rejectionReason = "" } = req.body || {};
    const data = await reviewKycDoc({
      id: req.params.id,
      docId: req.params.docId,
      reviewStatus,
      rejectionReason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: `Document marked as ${reviewStatus}.`,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Review KYC document error:",
      fallbackMessage: "Failed to review KYC document.",
    });
  }
};

// CUSTOMER LIFECYCLE TRANSITION (ACTIVE / DORMANT / FROZEN / DECEASED / CLOSED)
export const updateCustomerStatus = async (req, res) => {
  try {
    const { status, reason } = req.body || {};
    const data = await changeCustomerLifecycleStatus({
      id: req.params.id,
      status,
      reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: `Customer status updated to ${status}.`,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Update customer status error:",
      fallbackMessage: "Failed to update customer status.",
      useErrorMessage: true,
    });
  }
};

// AUDITED BRANCH TRANSFER FOR CUSTOMER CIF
export const transferCustomerBranch = async (req, res) => {
  try {
    const { targetBranchId, reason } = req.body || {};
    const { targetBranch, auditMetadata, data } = await transferCustomerToBranch({
      id: req.params.id,
      targetBranchId,
      reason,
      user: req.user,
    });

    res.locals.auditMetadata = auditMetadata;

    return res.status(200).json({
      success: true,
      message: `Customer transferred to ${targetBranch.branchCode} - ${targetBranch.branchName}.`,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Transfer customer branch error:",
      fallbackMessage: "Failed to transfer customer branch.",
    });
  }
};

// DEACTIVATE CUSTOMER
export const deactivateCustomer = async (req, res) => {
  try {
    const data = await deactivateCustomerProfile({
      id: req.params.id,
      reasonInput: req.body?.reason,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: "Customer deactivated and portal access revoked.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Deactivate customer error:",
      fallbackMessage: "Failed to deactivate customer.",
      useErrorMessage: true,
    });
  }
};

// PROVISION OR ISSUE ONE-TIME TEMPORARY PASSWORD FOR CUSTOMER NETBANKING PORTAL
export const provisionCustomerPortalAccess = async (req, res) => {
  try {
    const { auditMetadata, payload } = await provisionPortalAccessForCustomer({
      id: req.params.id,
      email: req.body?.email,
      user: req.user,
    });

    res.locals.auditMetadata = auditMetadata;

    return res.status(200).json({
      success: true,
      ...payload,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Provision portal access error:",
      fallbackMessage: "Failed to configure customer portal access.",
      useErrorMessage: true,
    });
  }
};

// ENABLE OR DISABLE CUSTOMER NETBANKING PORTAL ACCESS
export const toggleCustomerPortalStatus = async (req, res) => {
  try {
    const { portalEnabled } = req.body;
    const data = await setCustomerPortalStatus({
      id: req.params.id,
      portalEnabled,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: portalEnabled
        ? "Customer portal access enabled."
        : "Customer portal access disabled.",
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Toggle portal status error:",
      fallbackMessage: "Failed to update customer portal status.",
      useErrorMessage: true,
    });
  }
};

// VERIFY OR REJECT CUSTOMER KYC (WITH MAKER-CHECKER & MANDATORY REJECTION REASON)
export const updateCustomerKycStatus = async (req, res) => {
  try {
    const {
      kycStatus,
      rejectionReason = "",
      kycMode = "",
      ovdRef = "",
      ovdDocType = "",
    } = req.body;
    const data = await changeCustomerKycStatus({
      id: req.params.id,
      kycStatus,
      rejectionReason,
      kycMode,
      ovdRef,
      ovdDocType,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: `Customer KYC status updated to ${kycStatus}.`,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Update customer KYC status error:",
      fallbackMessage: "Failed to update customer KYC status.",
    });
  }
};

// ACTIVATE / RECORD PAID MEMBERSHIP (BRANCH WALK-IN OR LEGACY MEMBER)
export const activateCustomerMembership = async (req, res) => {
  try {
    const { membershipId, data } = await activateMembershipForCustomer({
      id: req.params.id,
      body: req.body,
      user: req.user,
    });

    return res.status(200).json({
      success: true,
      message: `Membership activated (${membershipId}).`,
      data,
    });
  } catch (error) {
    return handleCustomerError(res, error, {
      logLabel: "Activate customer membership error:",
      fallbackMessage: "Failed to activate membership.",
      duplicateMessage:
        "Membership ID or Payment ID is already assigned to another customer.",
    });
  }
};
