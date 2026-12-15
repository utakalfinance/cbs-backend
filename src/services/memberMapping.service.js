import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import WebsiteApplication from "../models/WebsiteApplication.js";
import {
  isValidAadhaar,
  isValidPan,
  maskDocumentNumber,
  validateOvdDocument,
} from "../utils/piiCrypto.js";
import { validateCustomerTypeAndAge } from "./customerHelpers.service.js";
import {
  buildCurrentAddress,
  buildPermanentAddress,
  mapAddressProofType,
  mapOvdType,
  normalizeCommunicationPref,
  normalizeGender,
  normalizeGuardianRelationship,
  normalizeIndianMobile,
  parseMemberDateOfBirth,
  resolvePaidMembershipAmount,
  trimSlice,
} from "./memberFieldNormalization.service.js";

const MIN_MEMBERSHIP_FEE_INR = 200;
const GENERIC_UTR_MARKERS = new Set([
  "UPI_PAYMENT_VERIFIED",
  "PAYMENT_VERIFIED",
  "VERIFIED",
  "NA",
  "N/A",
  "NONE",
  "CASH",
]);

export const mergeMemberWithApplication = (member, application) => {
  if (!application) return member;
  return {
    ...member,
    personalDetails: {
      ...(application.personalDetails || {}),
      ...(member.personalDetails || {}),
      pan: member.personalDetails?.pan || application.personalDetails?.pan || "",
    },
    contactDetails: {
      ...(application.contactDetails || {}),
      ...(member.contactDetails || {}),
      altMobile:
        member.contactDetails?.altMobile ||
        application.contactDetails?.altMobile ||
        "",
    },
    addressDetails: {
      ...(application.addressDetails || {}),
      ...(member.addressDetails || {}),
      district:
        member.addressDetails?.district ||
        application.addressDetails?.district ||
        "",
    },
    membershipDetails: {
      ...(application.membershipDetails || {}),
      ...(member.membershipDetails || {}),
      branch:
        member.membershipDetails?.branch ||
        member.branch ||
        application.membershipDetails?.branch ||
        application.branch ||
        "",
      introducer:
        member.membershipDetails?.introducer ||
        application.membershipDetails?.introducer ||
        "",
      empId:
        member.membershipDetails?.empId ||
        application.membershipDetails?.empId ||
        "",
    },
  };
};

export const matchCbsBranchId = (
  websiteBranchText,
  activeBranches = [],
  defaultBranchId = null
) => {
  const clean = trimSlice(websiteBranchText).toLowerCase();
  if (!clean || !Array.isArray(activeBranches) || activeBranches.length === 0) {
    return defaultBranchId;
  }
  const cleanBase = clean.replace(/\s+branch$/, "").trim();

  const exactCode = activeBranches.find(
    (b) => String(b.branchCode || "").trim().toLowerCase() === clean
  );
  if (exactCode) return exactCode._id;

  const exactName = activeBranches.find(
    (b) => String(b.branchName || "").trim().toLowerCase() === clean
  );
  if (exactName) return exactName._id;

  const baseMatch = activeBranches.find(
    (b) =>
      String(b.branchName || "")
        .trim()
        .toLowerCase()
        .replace(/\s+branch$/, "")
        .trim() === cleanBase
  );
  if (baseMatch) return baseMatch._id;

  if (cleanBase.length >= 3) {
    const partialMatch = activeBranches.find((b) =>
      String(b.branchName || "")
        .trim()
        .toLowerCase()
        .includes(cleanBase)
    );
    if (partialMatch) return partialMatch._id;
  }

  return defaultBranchId;
};

export const mapWebsiteMemberToCustomerPayload = (member, homeBranchId) => {
  const memberId = trimSlice(member?.memberId);
  if (!memberId) {
    return { error: "Missing memberId." };
  }

  if (member?.status !== "active") {
    return { skipReason: `Member status is '${member?.status || "unknown"}'.` };
  }

  const paidAmount = resolvePaidMembershipAmount(member);
  if (!Number.isFinite(paidAmount) || paidAmount < MIN_MEMBERSHIP_FEE_INR) {
    return {
      skipReason: `Paid amount (₹${paidAmount}) is below ₹${MIN_MEMBERSHIP_FEE_INR}.`,
    };
  }

  const fullNameFromParts = [
    member?.personalDetails?.firstName,
    member?.personalDetails?.middleName,
    member?.personalDetails?.lastName,
  ]
    .filter(Boolean)
    .join(" ");
  const fullName = trimSlice(member?.name || fullNameFromParts, 100);
  if (fullName.length < 2) {
    return { error: "Valid member name (at least 2 characters) is required." };
  }

  const phone = normalizeIndianMobile(
    member?.mobile || member?.contactDetails?.mobile
  );
  if (!phone) {
    return { error: "Valid 10-digit Indian mobile number is required." };
  }

  const email = trimSlice(
    member?.email || member?.contactDetails?.email
  ).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { error: "Valid member email address is required." };
  }

  const dob = parseMemberDateOfBirth(member?.personalDetails?.dob);
  if (!dob) {
    return { error: "Valid personalDetails.dob is required." };
  }

  const guardian =
    member?.nomineeDetails?.guardianName?.trim()
      ? {
          name: trimSlice(member.nomineeDetails.guardianName, 100),
          relationship: normalizeGuardianRelationship(
            member.nomineeDetails.guardianRelationship
          ),
        }
      : undefined;

  const { resolvedType: customerType, error: ageTypeError } =
    validateCustomerTypeAndAge({ customerType: undefined, dob, guardian });
  if (ageTypeError) {
    return { error: ageTypeError };
  }

  let panNumber;
  const rawPan = trimSlice(member?.personalDetails?.pan).toUpperCase();
  if (rawPan && isValidPan(rawPan)) {
    panNumber = rawPan;
  }

  let kycDocumentType;
  let kycDocumentNumber = "";
  let aadhaarNumber;

  const idProofMapped = mapOvdType(member?.documentDetails?.idProofType);
  const rawIdProofNumber = trimSlice(member?.documentDetails?.idProofNumber);

  if (idProofMapped === "pan") {
    const candidatePan = rawIdProofNumber.toUpperCase();
    if (!panNumber && isValidPan(candidatePan)) {
      panNumber = candidatePan;
    }
  } else if (idProofMapped && rawIdProofNumber) {
    if (validateOvdDocument(idProofMapped, rawIdProofNumber) === null) {
      kycDocumentType = idProofMapped;
      kycDocumentNumber = rawIdProofNumber;
      if (idProofMapped === "aadhaar") {
        const cleanAadhaar = rawIdProofNumber.replace(/[\s-]/g, "");
        if (isValidAadhaar(cleanAadhaar)) {
          aadhaarNumber = cleanAadhaar;
        }
      }
    }
  }

  const addressProofType = mapAddressProofType(
    member?.documentDetails?.addressProofType
  );
  const addressProofNumber = trimSlice(
    member?.documentDetails?.addressProofNumber
  );
  const addressProof = addressProofType
    ? {
        docType: addressProofType,
        maskedNumber: addressProofNumber
          ? maskDocumentNumber(addressProofNumber)
          : "",
      }
    : undefined;

  const rawPaymentId = trimSlice(member?.paymentDetails?.utrNumber);
  const paymentId =
    rawPaymentId && !GENERIC_UTR_MARKERS.has(rawPaymentId.toUpperCase())
      ? rawPaymentId
      : "";
  const paidDateCandidate =
    member?.paymentDetails?.paidAt || member?.joiningDate || member?.createdAt;
  const paidDate = paidDateCandidate ? new Date(paidDateCandidate) : new Date();
  const now = new Date();

  return {
    payload: {
      fullName,
      fatherOrSpouseName: trimSlice(member?.personalDetails?.fatherLegalName, 100),
      dateOfBirth: dob,
      gender: normalizeGender(member?.personalDetails?.gender),
      phone,
      email,
      address: buildPermanentAddress(member?.addressDetails),
      currentAddress: buildCurrentAddress(member?.addressDetails),
      occupation: trimSlice(member?.personalDetails?.occupation, 100) || undefined,
      taxIdType: panNumber ? "pan" : "form_60",
      aadhaarNumber,
      panNumber,
      kycDocumentType,
      kycDocumentNumber,
      ovdCoversCurrentAddress: true,
      addressProof,
      homeBranch: homeBranchId || null,
      customerType,
      communicationPreference: normalizeCommunicationPref(
        member?.membershipDetails?.preferredCommunication
      ),
      guardian,
      consentAccepted: true,
      consentAcceptedAt: Number.isNaN(paidDate.getTime()) ? now : paidDate,
      status: "pending_approval",
      approvalStatus: "pending",
      approvedAt: null,
      statusReason: "Synced from Utkal Finance website — awaiting KYC verification",
      kycStatus: "pending",
      portalEnabled: false,
      membershipId: memberId,
      membershipStatus: "active",
      membershipFeeAmount: paidAmount,
      membershipPaymentId: paymentId || undefined,
      membershipOrderId: trimSlice(member?.applicationRefId),
      membershipPaidAt: Number.isNaN(paidDate.getTime()) ? now : paidDate,
      membershipSource: "utkal_website",
      createdBy: null,
    },
  };
};

export const loadBranchSyncContext = async () => {
  const activeBranches = await Branch.find({ status: "active" })
    .select("_id branchCode branchName isHeadOffice")
    .lean();
  const headOffice = activeBranches.find((b) => b.isHeadOffice);
  const defaultBranchId =
    headOffice?._id || (activeBranches[0]?._id ?? null);
  return { activeBranches, defaultBranchId };
};

export const findLinkedApplicationForMember = async (member) => {
  if (member?.applicationId && mongoose.isValidObjectId(member.applicationId)) {
    const byObjId = await WebsiteApplication.findById(member.applicationId).lean();
    if (byObjId) return byObjId;
  }
  const refId = trimSlice(member?.applicationRefId);
  if (refId) {
    return WebsiteApplication.findOne({ applicationId: refId }).lean();
  }
  return null;
};
