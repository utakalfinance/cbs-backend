import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import User from "../models/user.model.js";
import WebsiteMember from "../models/WebsiteMember.js";
import {
  assertCustomerBranchAccess,
  assertNoBlockingProductsForClosure,
  assertValidObjectId,
  formatCustomerSafe,
  generateTemporaryPortalPassword,
  KYC_REVIEW_YEARS_BY_RISK,
  populateCustomerQuery,
} from "./customerHelpers.service.js";
import { LedgerError } from "./ledger.service.js";
import { sendPortalTemporaryPasswordEmail } from "../utils/emailService.js";
import {
  maskAadhaar,
  maskDocumentNumber,
  maskPan,
} from "../utils/piiCrypto.js";
import {
  deleteEncryptedDocument,
  readEncryptedDocument,
  saveEncryptedDocument,
} from "../utils/documentStorage.js";

const ROOT_OVD_DOC_TYPES = new Set([
  "aadhaar",
  "passport",
  "voter_id",
  "driving_license",
  "nrega_job_card",
  "npr_letter",
]);

const formatDocMaskedRef = (docType, rawRef = "") => {
  const clean = String(rawRef || "").trim();
  if (!clean) return "";
  if (/[*X]/i.test(clean)) return clean;
  if (docType === "aadhaar") return maskAadhaar(clean);
  if (docType === "pan") return maskPan(clean);
  return maskDocumentNumber(clean);
};

const syncCustomerOvdRefFromDocument = (
  customer,
  { docCategory, docType, maskedNumber }
) => {
  if (docCategory !== "identity") return;
  const displayRef = formatDocMaskedRef(docType, maskedNumber);
  if (!displayRef) return;

  if (
    docType === "aadhaar" &&
    !customer.aadhaarMasked?.trim() &&
    !customer.aadhaarNumber?.trim()
  ) {
    customer.aadhaarMasked = displayRef;
  } else if (
    docType === "pan" &&
    !customer.panMasked?.trim() &&
    !customer.panNumber?.trim()
  ) {
    customer.panMasked = displayRef;
  } else if (
    ROOT_OVD_DOC_TYPES.has(docType) &&
    (!customer.kycDocumentType?.trim() || !customer.kycDocumentMasked?.trim())
  ) {
    customer.kycDocumentType = docType;
    customer.kycDocumentMasked = displayRef;
  }
};

export const decideCustomerOnboarding = async ({
  id,
  decision,
  rejectionReason = "",
  user,
}) => {
  assertValidObjectId(id);

  let cleanRejectionReason = "";
  if (decision === "rejected") {
    cleanRejectionReason = String(rejectionReason || "").trim();
    if (cleanRejectionReason.length < 5) {
      throw new LedgerError(
        "Rejection reason (min 5 characters) is required.",
        400
      );
    }
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  if (
    customer.approvalStatus !== "pending" &&
    customer.status !== "pending_approval"
  ) {
    throw new LedgerError("Customer onboarding is not pending approval.", 409);
  }

  if (
    user?.role !== "super_admin" &&
    String(customer.createdBy) === String(user._id)
  ) {
    throw new LedgerError(
      decision === "approved"
        ? "Maker-checker violation: you cannot approve a customer you created."
        : "Maker-checker violation: you cannot reject a customer you created.",
      403
    );
  }

  const now = new Date();
  customer.approvalStatus = decision === "approved" ? "approved" : "rejected";
  customer.status = decision === "approved" ? "active" : "inactive";
  customer.approvedBy = user._id;
  customer.approvedAt = now;
  customer.statusReason =
    decision === "approved"
      ? "Onboarding approved"
      : cleanRejectionReason.slice(0, 300);
  customer.statusChangedAt = now;
  customer.statusChangedBy = user._id;
  customer.updatedBy = user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return formatCustomerSafe(populated);
};

export const uploadKycDocumentForCustomer = async ({ id, body, user }) => {
  assertValidObjectId(id);

  const {
    docCategory,
    docType,
    maskedNumber = "",
    fileName,
    mimeType,
    contentBase64,
  } = body || {};

  if (!docCategory || !docType || !contentBase64) {
    throw new LedgerError(
      "docCategory, docType, and file contentBase64 are required.",
      400
    );
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  const savedFile = await saveEncryptedDocument({
    category: "kyc-documents",
    entityCode: customer.customerCode,
    fileName,
    mimeType,
    contentBase64,
  });

  const resolvedCategory =
    docType === "photo"
      ? "photo"
      : docType === "signature"
        ? "signature"
        : docCategory;

  const formattedRef = formatDocMaskedRef(docType, maskedNumber);

  customer.kycDocuments.push({
    docCategory: resolvedCategory,
    docType,
    maskedNumber: formattedRef,
    fileName: savedFile.fileName,
    mimeType: savedFile.mimeType,
    storageKey: savedFile.storageKey,
    uploadedBy: user._id,
    uploadedAt: new Date(),
  });

  syncCustomerOvdRefFromDocument(customer, {
    docCategory: resolvedCategory,
    docType,
    maskedNumber: formattedRef,
  });

  if (customer.kycStatus === "verified") {
    customer.kycStatus = "pending";
    customer.kycVerifiedBy = null;
    customer.kycVerifiedAt = null;
    customer.kycNextReviewDate = null;
    customer.kycHistory.push({
      status: "pending",
      reviewedBy: user._id,
      reviewedAt: new Date(),
      reason: `New KYC document (${docType}) uploaded; re-verification required`,
      kycMode: customer.kycMode || "",
    });
  }

  customer.updatedBy = user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return {
    auditMetadata: {
      customerCode: customer.customerCode,
      docCategory,
      docType,
      fileName: savedFile.fileName,
    },
    data: formatCustomerSafe(populated),
  };
};

export const fetchCustomerKycDocFile = async ({ id, docId, user }) => {
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    throw new LedgerError("Invalid customer or document ID.", 400);
  }

  const customer = await Customer.findById(id).select(
    "customerCode homeBranch kycDocuments"
  );
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    throw new LedgerError("KYC document not found.", 404);
  }

  const fileBuf = await readEncryptedDocument(doc.storageKey);
  return { customer, doc, fileBuf };
};

export const removeCustomerKycDoc = async ({ id, docId, user }) => {
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    throw new LedgerError("Invalid customer or document ID.", 400);
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  if (
    customer.kycStatus === "verified" &&
    !["super_admin", "branch_manager"].includes(user?.role)
  ) {
    throw new LedgerError(
      "Only a manager or administrator can delete documents of a KYC-verified customer.",
      403
    );
  }

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    throw new LedgerError("KYC document not found.", 404);
  }

  const storageKey = doc.storageKey;
  doc.deleteOne();
  customer.updatedBy = user._id;
  await customer.save();
  await deleteEncryptedDocument(storageKey);

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return formatCustomerSafe(populated);
};

export const reviewKycDoc = async ({
  id,
  docId,
  reviewStatus,
  rejectionReason = "",
  user,
}) => {
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(docId)) {
    throw new LedgerError("Invalid customer or document ID.", 400);
  }

  if (!["verified", "rejected"].includes(reviewStatus)) {
    throw new LedgerError("reviewStatus must be verified or rejected.", 400);
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  const doc = customer.kycDocuments.id(docId);
  if (!doc) {
    throw new LedgerError("KYC document not found.", 404);
  }

  if (
    user?.role !== "super_admin" &&
    doc.uploadedBy &&
    String(doc.uploadedBy) === String(user._id)
  ) {
    throw new LedgerError(
      "Maker-checker violation: you cannot review a document you uploaded.",
      403
    );
  }

  if (reviewStatus === "rejected") {
    const cleanReason = String(rejectionReason || "").trim();
    if (cleanReason.length < 5) {
      throw new LedgerError(
        "A rejection reason (min 5 characters) is required when rejecting a document.",
        400
      );
    }
    doc.reviewStatus = "rejected";
    doc.reviewedBy = user._id;
    doc.reviewedAt = new Date();
    doc.rejectionReason = cleanReason.slice(0, 300);

    if (customer.kycStatus === "verified") {
      customer.kycStatus = "pending";
      customer.kycVerifiedBy = null;
      customer.kycVerifiedAt = null;
      customer.kycNextReviewDate = null;
      customer.kycHistory.push({
        status: "pending",
        reviewedBy: user._id,
        reviewedAt: new Date(),
        reason: `KYC reset after document (${doc.docType}) was rejected: ${cleanReason}`,
        kycMode: customer.kycMode || "",
      });
    }
  } else {
    doc.reviewStatus = "verified";
    doc.reviewedBy = user._id;
    doc.reviewedAt = new Date();
    doc.rejectionReason = "";
  }

  customer.updatedBy = user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return formatCustomerSafe(populated);
};

export const changeCustomerLifecycleStatus = async ({
  id,
  status,
  reason,
  user,
}) => {
  assertValidObjectId(id);

  const allowedTargets = ["active", "dormant", "frozen", "deceased", "closed"];
  if (!allowedTargets.includes(status)) {
    throw new LedgerError(
      `status must be one of: ${allowedTargets.join(", ")}.`,
      400
    );
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid status change reason (min 5 characters) is required.",
      400
    );
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        throw new LedgerError("Customer not found.", 404);
      }

      await assertCustomerBranchAccess(user, customer);

      if (status === "active" && customer.approvalStatus !== "approved") {
        throw new LedgerError(
          "Customer onboarding must be approved before activating.",
          400
        );
      }

      if (status === "closed") {
        await assertNoBlockingProductsForClosure(customer._id);
      }

      const revokePortal = ["frozen", "deceased", "closed"].includes(status);

      customer.status = status;
      customer.statusReason = cleanReason.slice(0, 300);
      customer.statusChangedAt = new Date();
      customer.statusChangedBy = user._id;
      customer.updatedBy = user._id;
      if (revokePortal) {
        customer.portalEnabled = false;
      }
      await customer.save({ session });

      if (revokePortal && customer.user) {
        await User.findByIdAndUpdate(
          customer.user,
          {
            $set: { status: "inactive" },
            $inc: { tokenVersion: 1 },
          },
          { session }
        );
      }

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return formatCustomerSafe(updatedCustomer);
  } finally {
    await session.endSession();
  }
};

export const transferCustomerToBranch = async ({
  id,
  targetBranchId,
  reason,
  user,
}) => {
  assertValidObjectId(id);

  if (!targetBranchId || !mongoose.isValidObjectId(targetBranchId)) {
    throw new LedgerError("Valid targetBranchId is required.", 400);
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid branch transfer reason (min 5 characters) is required.",
      400
    );
  }

  const [customer, targetBranch] = await Promise.all([
    Customer.findById(id).populate("homeBranch", "branchCode branchName"),
    Branch.findOne({ _id: targetBranchId, status: "active" }).lean(),
  ]);

  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }
  if (!targetBranch) {
    throw new LedgerError("Active target branch not found.", 404);
  }
  if (["closed", "deceased"].includes(customer.status)) {
    throw new LedgerError(
      `Cannot transfer branch for a ${customer.status} customer.`,
      400
    );
  }
  if (
    customer.homeBranch &&
    String(customer.homeBranch._id || customer.homeBranch) === String(targetBranch._id)
  ) {
    throw new LedgerError("Customer is already assigned to this branch.", 400);
  }

  const fromBranchCode = customer.homeBranch?.branchCode || "UNASSIGNED";
  customer.homeBranch = targetBranch._id;
  customer.statusReason =
    `Branch transfer (${fromBranchCode} -> ${targetBranch.branchCode}): ${cleanReason}`.slice(
      0,
      300
    );
  customer.updatedBy = user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return {
    targetBranch,
    auditMetadata: {
      customerCode: customer.customerCode,
      fromBranch: fromBranchCode,
      toBranch: targetBranch.branchCode,
      reason: cleanReason,
    },
    data: formatCustomerSafe(populated),
  };
};

export const deactivateCustomerProfile = async ({ id, reasonInput, user }) => {
  assertValidObjectId(id);

  const reason = String(reasonInput || "Deactivated by administrator").trim();
  await assertNoBlockingProductsForClosure(id);

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        throw new LedgerError("Customer not found.", 404);
      }

      await assertCustomerBranchAccess(user, customer);

      customer.status = "inactive";
      customer.portalEnabled = false;
      customer.statusReason = reason.slice(0, 300);
      customer.statusChangedAt = new Date();
      customer.statusChangedBy = user._id;
      customer.updatedBy = user._id;
      await customer.save({ session });

      if (customer.user) {
        await User.findByIdAndUpdate(
          customer.user,
          {
            $set: { status: "inactive" },
            $inc: { tokenVersion: 1 },
          },
          { session }
        );
      }

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return formatCustomerSafe(updatedCustomer);
  } finally {
    await session.endSession();
  }
};

export const provisionPortalAccessForCustomer = async ({ id, email, user }) => {
  assertValidObjectId(id);

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;
    let targetEmail = "";
    let isReset = false;
    const temporaryPassword = generateTemporaryPortalPassword();

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        throw new LedgerError("Customer not found.", 404);
      }

      isReset = Boolean(customer.user);
      await assertCustomerBranchAccess(user, customer);

      if (customer.status !== "active") {
        throw new LedgerError(
          "Portal access can only be enabled for active customers.",
          400
        );
      }

      if (customer.kycStatus !== "verified") {
        throw new LedgerError(
          "Customer KYC must be verified before enabling NetBanking portal access.",
          400
        );
      }

      const resolvedEmail = (email?.trim() || customer.email || "")
        .toLowerCase()
        .trim();
      if (!resolvedEmail) {
        throw new LedgerError(
          "Customer email is required to enable NetBanking portal login.",
          400
        );
      }
      targetEmail = resolvedEmail;

      const passwordHash = await bcrypt.hash(temporaryPassword, 10);

      if (customer.user) {
        const existingUser = await User.findById(customer.user).session(session);
        if (existingUser) {
          if (existingUser.email !== resolvedEmail) {
            const clash = await User.findOne({
              email: resolvedEmail,
              _id: { $ne: existingUser._id },
            }).session(session);
            if (clash) {
              throw new LedgerError(
                "Email is already registered to another user account.",
                400
              );
            }
            existingUser.email = resolvedEmail;
          }
          existingUser.name = customer.fullName;
          existingUser.password = passwordHash;
          existingUser.status = "active";
          existingUser.mustChangePassword = true;
          existingUser.failedLoginAttempts = 0;
          existingUser.lockedUntil = null;
          existingUser.tokenVersion = (existingUser.tokenVersion || 0) + 1;
          await existingUser.save({ session });
        }
      } else {
        const clash = await User.findOne({ email: resolvedEmail }).session(session);
        if (clash) {
          throw new LedgerError(
            "Email is already registered to another user account.",
            400
          );
        }

        let isAssociateMember = false;
        let websiteMemberId = null;
        if (customer.membershipId) {
          const wm = await WebsiteMember.findOne({
            memberId: customer.membershipId,
          })
            .select("_id role membershipType")
            .lean();
          if (wm) {
            websiteMemberId = wm._id;
            isAssociateMember =
              wm.role === "associate" ||
              /associate/i.test(String(wm.membershipType || ""));
          }
        }

        const [portalUser] = await User.create(
          [
            {
              name: customer.fullName,
              email: resolvedEmail,
              password: passwordHash,
              role: "customer",
              isAssociate: isAssociateMember,
              ...(isAssociateMember
                ? { associateMemberId: customer.membershipId }
                : {}),
              ...(websiteMemberId ? { websiteMember: websiteMemberId } : {}),
              customer: customer._id,
              status: "active",
              mustChangePassword: true,
            },
          ],
          { session }
        );
        customer.user = portalUser._id;
      }

      if (!customer.email && resolvedEmail) {
        customer.email = resolvedEmail;
      }
      customer.portalEnabled = true;
      customer.updatedBy = user._id;
      await customer.save({ session });

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    const emailResult = await sendPortalTemporaryPasswordEmail({
      to: targetEmail,
      customerName: updatedCustomer.fullName,
      customerCode: updatedCustomer.customerCode,
      temporaryPassword,
      isReset,
    });

    const auditMetadata = {
      portalAction: "ONE_TIME_TEMPORARY_PASSWORD_ISSUED",
      emailSent: Boolean(emailResult?.delivered),
      emailMode: emailResult?.mode || "unknown",
    };

    if (emailResult?.delivered) {
      return {
        auditMetadata,
        payload: {
          message: `One-time NetBanking temporary password emailed to ${targetEmail}. Customer must change it on first login.`,
          data: formatCustomerSafe(updatedCustomer),
          emailSent: true,
          deliveredTo: targetEmail,
        },
      };
    }

    return {
      auditMetadata,
      payload: {
        message:
          "One-time NetBanking temporary password generated. Email delivery is not configured or failed, so share it securely once.",
        data: formatCustomerSafe(updatedCustomer),
        emailSent: false,
        emailReason: emailResult?.reason || "",
        temporaryPassword,
      },
    };
  } finally {
    await session.endSession();
  }
};

export const setCustomerPortalStatus = async ({ id, portalEnabled, user }) => {
  assertValidObjectId(id);

  if (typeof portalEnabled !== "boolean") {
    throw new LedgerError("portalEnabled boolean is required.", 400);
  }

  const session = await mongoose.startSession();
  try {
    let updatedCustomer;

    await session.withTransaction(async () => {
      const customer = await Customer.findById(id).session(session);
      if (!customer) {
        throw new LedgerError("Customer not found.", 404);
      }

      await assertCustomerBranchAccess(user, customer);

      if (!customer.user) {
        throw new LedgerError(
          "Portal login has not been provisioned for this customer yet.",
          400
        );
      }

      if (
        portalEnabled &&
        (customer.status !== "active" || customer.kycStatus !== "verified")
      ) {
        throw new LedgerError(
          "Customer must be active with verified KYC before activating NetBanking portal access.",
          400
        );
      }

      customer.portalEnabled = portalEnabled;
      customer.updatedBy = user._id;
      await customer.save({ session });

      await User.findByIdAndUpdate(
        customer.user,
        {
          $set: { status: portalEnabled ? "active" : "inactive" },
          ...(!portalEnabled ? { $inc: { tokenVersion: 1 } } : {}),
        },
        { session }
      );

      updatedCustomer = await populateCustomerQuery(
        Customer.findById(customer._id).session(session)
      );
    });

    return formatCustomerSafe(updatedCustomer);
  } finally {
    await session.endSession();
  }
};

export const changeCustomerKycStatus = async ({
  id,
  kycStatus,
  rejectionReason = "",
  kycMode = "",
  ovdRef = "",
  ovdDocType = "",
  user,
}) => {
  assertValidObjectId(id);

  if (!["pending", "verified", "rejected"].includes(kycStatus)) {
    throw new LedgerError(
      "kycStatus must be pending, verified, or rejected.",
      400
    );
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  if (["closed", "deceased", "inactive"].includes(customer.status)) {
    throw new LedgerError(
      `Cannot update KYC status for ${customer.status} customer.`,
      400
    );
  }

  const lastMakerId = customer.updatedBy || customer.createdBy;
  if (
    user?.role !== "super_admin" &&
    lastMakerId &&
    String(lastMakerId) === String(user._id)
  ) {
    throw new LedgerError(
      "Maker-checker violation: you cannot verify or reject KYC details you created or last modified.",
      403
    );
  }

  if (kycStatus === "verified") {
    const docs = Array.isArray(customer.kycDocuments) ? customer.kycDocuments : [];
    const hasIdentityUpload = docs.some(
      (d) => d.docCategory === "identity" && d.reviewStatus !== "rejected"
    );
    const hasAddressUpload = docs.some(
      (d) => d.docCategory === "address" && d.reviewStatus !== "rejected"
    );

    if (!hasIdentityUpload) {
      throw new LedgerError(
        "At least one uploaded Identity/OVD proof document is required before verifying KYC.",
        400
      );
    }

    if (customer.ovdCoversCurrentAddress === false && !hasAddressUpload) {
      throw new LedgerError(
        "An uploaded Current Address proof document is required because the primary OVD does not cover the current address.",
        400
      );
    }

    const identityDoc = docs.find(
      (d) => d.docCategory === "identity" && d.reviewStatus !== "rejected"
    );
    let identityDocWithRef = docs.find(
      (d) =>
        d.docCategory === "identity" &&
        d.reviewStatus !== "rejected" &&
        Boolean(d.maskedNumber?.trim())
    );

    const cleanOvdRef = String(ovdRef || "").trim();
    if (!identityDocWithRef && cleanOvdRef && identityDoc) {
      const resolvedType = String(ovdDocType || identityDoc.docType || "aadhaar").trim();
      const formattedRef = formatDocMaskedRef(resolvedType, cleanOvdRef);
      if (formattedRef) {
        identityDoc.maskedNumber = formattedRef;
        identityDocWithRef = identityDoc;
      }
    }

    if (identityDocWithRef) {
      syncCustomerOvdRefFromDocument(customer, identityDocWithRef);
    }

    const hasIdDetails =
      Boolean(customer.aadhaarNumber?.trim() || customer.aadhaarMasked?.trim()) ||
      Boolean(customer.panNumber?.trim() || customer.panMasked?.trim()) ||
      (Boolean(customer.kycDocumentType?.trim()) &&
        Boolean(
          customer.kycDocumentNumber?.trim() || customer.kycDocumentMasked?.trim()
        )) ||
      Boolean(identityDocWithRef);

    if (!hasIdDetails) {
      throw new LedgerError(
        "Customer must have Aadhaar, PAN, or OVD identifier details on file before verification.",
        400
      );
    }

    if (customer.kycDocumentExpiry) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (new Date(customer.kycDocumentExpiry) < todayStart) {
        throw new LedgerError(
          "Primary OVD document has expired. Please collect a renewed document before verifying KYC.",
          400
        );
      }
    }

    const now = new Date();
    for (const d of docs) {
      if (d.reviewStatus === "pending") {
        d.reviewStatus = "verified";
        d.reviewedBy = user._id;
        d.reviewedAt = now;
        d.rejectionReason = "";
      }
    }

    const reviewYears = KYC_REVIEW_YEARS_BY_RISK[customer.riskCategory || "low"] || 10;
    const nextReview = new Date();
    nextReview.setFullYear(nextReview.getFullYear() + reviewYears);

    customer.kycStatus = "verified";
    customer.kycVerifiedBy = user._id;
    customer.kycVerifiedAt = now;
    customer.kycNextReviewDate = nextReview;
    customer.kycRejectionReason = "";
    if (kycMode) customer.kycMode = kycMode;

    if (
      customer.status === "pending_approval" ||
      customer.approvalStatus === "pending"
    ) {
      customer.status = "active";
      customer.approvalStatus = "approved";
      customer.approvedBy = user._id;
      customer.approvedAt = now;
      customer.statusReason = "Activated upon KYC verification";
      customer.statusChangedAt = now;
      customer.statusChangedBy = user._id;
    }
  } else if (kycStatus === "rejected") {
    const cleanReason = String(rejectionReason || "").trim();
    if (cleanReason.length < 5) {
      throw new LedgerError(
        "A rejection reason (min 5 characters) is required when rejecting KYC.",
        400
      );
    }
    customer.kycStatus = "rejected";
    customer.kycVerifiedBy = user._id;
    customer.kycVerifiedAt = new Date();
    customer.kycNextReviewDate = null;
    customer.kycRejectionReason = cleanReason.slice(0, 300);
  } else {
    customer.kycStatus = "pending";
    customer.kycVerifiedBy = null;
    customer.kycVerifiedAt = null;
    customer.kycNextReviewDate = null;
    customer.kycRejectionReason = "";
  }

  customer.kycHistory.push({
    status: kycStatus,
    reviewedBy: user._id,
    reviewedAt: new Date(),
    reason:
      kycStatus === "rejected"
        ? String(rejectionReason || "").trim()
        : kycStatus === "verified"
          ? "KYC verified"
          : "KYC reset to pending",
    kycMode: customer.kycMode || "",
  });

  customer.updatedBy = user._id;
  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return formatCustomerSafe(populated);
};

export const activateMembershipForCustomer = async ({ id, body, user }) => {
  assertValidObjectId(id);

  const feeAmount = Number(body?.feeAmount ?? 200);
  if (!Number.isFinite(feeAmount) || feeAmount < 200) {
    throw new LedgerError("Membership fee must be at least ₹200.", 400);
  }

  const customer = await Customer.findById(id);
  if (!customer) {
    throw new LedgerError("Customer not found.", 404);
  }

  await assertCustomerBranchAccess(user, customer);

  if (customer.membershipStatus === "active") {
    throw new LedgerError(
      `Customer already has active membership (${customer.membershipId || "verified"}).`,
      409
    );
  }

  const rawMembershipId = String(body?.membershipId || "").trim();
  const rawPaymentId = String(body?.paymentId || "").trim();

  customer.membershipId =
    rawMembershipId ||
    customer.membershipId ||
    `UF-MEM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  customer.membershipStatus = "active";
  customer.membershipFeeAmount = feeAmount;
  customer.membershipPaymentId =
    rawPaymentId ||
    customer.membershipPaymentId ||
    `BRANCH-FEE-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  customer.membershipPaidAt = new Date();
  customer.membershipSource = customer.membershipSource || "branch";
  customer.updatedBy = user._id;

  await customer.save();

  const populated = await populateCustomerQuery(Customer.findById(customer._id));
  return {
    membershipId: customer.membershipId,
    data: formatCustomerSafe(populated),
  };
};
