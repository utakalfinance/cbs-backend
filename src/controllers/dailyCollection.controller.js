import { handleServiceError } from "../services/makerChecker.service.js";
import {
  listAssociatesForUser,
  lookupCustomerTargets,
  toggleAssociateCollectionAccess,
} from "../services/dailyCollectionAssociate.service.js";
import {
  approveCollectionBatchForUser,
  createCollectionBatchForUser,
  listCollectionBatchesForUser,
  rejectCollectionBatchForUser,
} from "../services/dailyCollectionBatch.service.js";
import {
  listAssociateCommissionsForUser,
  payAssociateCommission,
} from "../services/dailyCollectionCommission.service.js";

// LIST ASSOCIATE MEMBERS (FROM WEBSITE MEMBERS + LINKED SINGLE NETBANKING LOGIN)
export const listAssociates = async (req, res) => {
  try {
    const data = await listAssociatesForUser();
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to load associate members",
      fallbackMessage: "Failed to load associate members",
      useErrorMessage: true,
    });
  }
};

// TOGGLE ASSOCIATE COLLECTION ACCESS ON AN EXISTING NETBANKING PORTAL LOGIN (SINGLE LOGIN)
export const toggleAssociateAccess = async (req, res) => {
  try {
    const result = await toggleAssociateCollectionAccess({
      body: req.body,
      user: req.user,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to update associate collection access",
      fallbackMessage: "Failed to update associate collection access",
      useErrorMessage: true,
    });
  }
};

// LOOKUP CUSTOMER + COLLECTION TARGETS (SAVINGS / RD / LOAN EMI)
export const lookupCollectionTargets = async (req, res) => {
  try {
    const { customerId, search = "" } = req.query;
    const data = await lookupCustomerTargets({
      customerId,
      search,
      user: req.user,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to load customer collection targets",
      fallbackMessage: "Failed to load customer collection targets",
      useErrorMessage: true,
    });
  }
};

// SUBMIT DAILY COLLECTION BATCH (ASSOCIATE SELF OR STAFF ON BEHALF)
export const createCollectionBatch = async (req, res) => {
  try {
    const { batchNumber, data } = await createCollectionBatchForUser({
      body: req.body,
      user: req.user,
    });
    return res.status(201).json({
      success: true,
      message: `Collection batch ${batchNumber} submitted for Cashier/Manager approval.`,
      data,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to submit daily collection batch",
      fallbackMessage: "Failed to submit daily collection batch",
      useErrorMessage: true,
    });
  }
};

// LIST DAILY COLLECTION BATCHES
export const getCollectionBatches = async (req, res) => {
  try {
    const result = await listCollectionBatchesForUser({
      query: req.query,
      user: req.user,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to load daily collection batches",
      fallbackMessage: "Failed to load daily collection batches",
      useErrorMessage: true,
    });
  }
};

// APPROVE & POST COLLECTION BATCH (MAKER-CHECKER ATOMIC SETTLEMENT)
export const approveCollectionBatch = async (req, res) => {
  try {
    const { cashHandedOver, approvalRemarks = "" } = req.body || {};
    const populated = await approveCollectionBatchForUser({
      id: req.params.id,
      cashHandedOver,
      approvalRemarks,
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      message: `Batch ${populated.batchNumber} verified and posted to customer ledgers.`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to approve collection batch",
      fallbackMessage: "Failed to approve collection batch",
      useErrorMessage: true,
    });
  }
};

// REJECT COLLECTION BATCH
export const rejectCollectionBatch = async (req, res) => {
  try {
    const populated = await rejectCollectionBatchForUser({
      id: req.params.id,
      rejectionReason: req.body?.rejectionReason,
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      message: `Batch ${populated.batchNumber} rejected.`,
      data: populated,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to reject collection batch",
      fallbackMessage: "Failed to reject collection batch",
      useErrorMessage: true,
    });
  }
};

// LIST ASSOCIATE COMMISSIONS
export const getCommissions = async (req, res) => {
  try {
    const result = await listAssociateCommissionsForUser({
      status: req.query.status,
      user: req.user,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to load associate commissions",
      fallbackMessage: "Failed to load associate commissions",
      useErrorMessage: true,
    });
  }
};

// PAY OUT ACCRUED COMMISSION
export const payCommission = async (req, res) => {
  try {
    const { payoutMode = "cash", payoutReference = "" } = req.body || {};
    const updatedDoc = await payAssociateCommission({
      id: req.params.id,
      payoutMode,
      payoutReference,
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      message: `Commission ${updatedDoc.commissionNumber} marked paid.`,
      data: updatedDoc,
    });
  } catch (error) {
    return handleServiceError(res, error, {
      logLabel: "Failed to pay commission",
      fallbackMessage: "Failed to pay commission",
      useErrorMessage: true,
    });
  }
};
