import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import User from "../models/user.model.js";
import WebsiteApplication from "../models/WebsiteApplication.js";
import WebsiteMember from "../models/WebsiteMember.js";
import { sendPortalTemporaryPasswordEmail } from "../utils/emailService.js";
import {
  isValidAadhaar,
  isValidPan,
  maskDocumentNumber,
  validateOvdDocument,
} from "../utils/piiCrypto.js";
import {
  assertUniqueCustomerIdentifiers,
  generateTemporaryPortalPassword,
  validateCustomerTypeAndAge,
} from "../controllers/customer.controller.js";

const MIN_MEMBERSHIP_FEE_INR = 200;
const DEFAULT_SYNC_INTERVAL_MS = 30 * 1000;
const MIN_SYNC_INTERVAL_MS = 5 * 1000;
const STARTUP_DELAY_MS = 5 * 1000;
const GENERIC_UTR_MARKERS = new Set([
  "UPI_PAYMENT_VERIFIED",
  "PAYMENT_VERIFIED",
  "VERIFIED",
  "NA",
  "N/A",
  "NONE",
  "CASH",
]);

let syncRunning = false;
let workerStarted = false;
const skippedMemberCache = new Map();

const trimSlice = (value, maxLen) => {
  const str = String(value || "").trim();
  if (!str) return "";
  return maxLen ? str.slice(0, maxLen) : str;
};

export const normalizeIndianMobile = (raw) => {
  if (!raw) return "";
  let digits = String(raw).replace(/[\s()-]/g, "");
  if (digits.startsWith("+91") && digits.length === 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith("91") && digits.length === 12) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0") && digits.length === 11) {
    digits = digits.slice(1);
  }
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
};

export const parseMemberDateOfBirth = (raw) => {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) || raw >= new Date() ? null : raw;
  }

  const str = String(raw).trim();
  if (!str) return null;

  let parsed = null;

  // DD/MM/YYYY or DD-MM-YYYY (common in Indian registration forms)
  const dmyMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    const candidate = new Date(Date.UTC(year, month - 1, day));
    if (
      candidate.getUTCFullYear() === year &&
      candidate.getUTCMonth() === month - 1 &&
      candidate.getUTCDate() === day
    ) {
      parsed = candidate;
    }
  } else {
    // YYYY-MM-DD
    const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (ymdMatch) {
      const year = Number(ymdMatch[1]);
      const month = Number(ymdMatch[2]);
      const day = Number(ymdMatch[3]);
      const candidate = new Date(Date.UTC(year, month - 1, day));
      if (
        candidate.getUTCFullYear() === year &&
        candidate.getUTCMonth() === month - 1 &&
        candidate.getUTCDate() === day
      ) {
        parsed = candidate;
      }
    } else {
      const candidate = new Date(str);
      if (!Number.isNaN(candidate.getTime())) {
        parsed = candidate;
      }
    }
  }

  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  if (parsed.getUTCFullYear() < 1900 || parsed >= new Date()) return null;
  return parsed;
};

const normalizeGender = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "male" || clean === "m") return "male";
  if (clean === "female" || clean === "f") return "female";
  if (
    ["other", "others", "transgender", "non-binary", "nonbinary"].includes(clean)
  ) {
    return "other";
  }
  return undefined;
};

const normalizeCommunicationPref = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "email") return "email";
  if (clean === "sms" || clean === "phone") return "sms";
  if (clean === "none") return "none";
  return "both";
};

const normalizeGuardianRelationship = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "father") return "father";
  if (clean === "mother") return "mother";
  if (clean.includes("guardian")) return "legal_guardian";
  return clean ? "other" : "";
};

const mapOvdType = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("aadha")) return "aadhaar";
  if (clean.includes("passport")) return "passport";
  if (clean.includes("voter") || clean.includes("epic")) return "voter_id";
  if (clean.includes("driving") || clean === "dl") return "driving_license";
  if (clean.includes("nrega")) return "nrega_job_card";
  if (clean.includes("npr")) return "npr_letter";
  if (clean.includes("pan")) return "pan";
  return "";
};

const mapAddressProofType = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  if (
    clean.includes("utility") ||
    clean.includes("electric") ||
    clean.includes("water") ||
    clean.includes("gas") ||
    clean.includes("bill")
  ) {
    return "utility_bill";
  }
  if (clean.includes("bank") || clean.includes("statement") || clean.includes("passbook")) {
    return "bank_statement";
  }
  if (clean.includes("rent") || clean.includes("lease")) return "rent_agreement";
  if (clean.includes("property") || clean.includes("tax")) return "property_tax";
  return "other";
};

export const resolvePaidMembershipAmount = (member) => {
  if (typeof member?.paymentDetails?.amount === "number") {
    return member.paymentDetails.amount;
  }
  if (typeof member?.totalContribution === "number") {
    return member.totalContribution;
  }
  if (typeof member?.membershipAmount === "number") {
    return member.membershipAmount;
  }
  const nestedAmount = Number(member?.membershipDetails?.membershipAmount);
  return Number.isFinite(nestedAmount) ? nestedAmount : 0;
};

const buildPermanentAddress = (addressDetails) => {
  if (!addressDetails) return undefined;
  const line1 = trimSlice(addressDetails.address1, 150);
  const line2 = trimSlice(
    [addressDetails.address2, addressDetails.villageTown]
      .filter(Boolean)
      .join(", "),
    150
  );
  const city = trimSlice(
    addressDetails.district || addressDetails.villageTown,
    80
  );
  const state = trimSlice(addressDetails.state, 80);
  const rawPin = trimSlice(addressDetails.pincode, 10);
  const pincode = /^\d{6}$/.test(rawPin) ? rawPin : undefined;

  if (!line1 && !line2 && !city && !state && !pincode) {
    return undefined;
  }

  return { line1, line2, city, state, pincode };
};

const buildCurrentAddress = (addressDetails) => {
  if (!addressDetails || addressDetails.sameAsResidential !== false) {
    return { sameAsPermanent: true };
  }

  const rawPin = trimSlice(addressDetails.commPincode, 10);
  const pincode = /^\d{6}$/.test(rawPin) ? rawPin : undefined;

  return {
    sameAsPermanent: false,
    line1: trimSlice(addressDetails.commAddress1, 150),
    line2: trimSlice(
      [addressDetails.commAddress2, addressDetails.commVillageTown]
        .filter(Boolean)
        .join(", "),
      150
    ),
    city: trimSlice(
      addressDetails.commDistrict || addressDetails.commVillageTown,
      80
    ),
    state: trimSlice(addressDetails.commState, 80),
    pincode,
  };
};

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
      status: "active",
      approvalStatus: "approved",
      approvedAt: now,
      statusReason: "Auto-activated via Utkal Finance website member sync",
      kycStatus: "pending",
      portalEnabled: true,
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

const loadBranchSyncContext = async () => {
  const activeBranches = await Branch.find({ status: "active" })
    .select("_id branchCode branchName isHeadOffice")
    .lean();
  const headOffice = activeBranches.find((b) => b.isHeadOffice);
  const defaultBranchId =
    headOffice?._id || (activeBranches[0]?._id ?? null);
  return { activeBranches, defaultBranchId };
};

const findLinkedApplicationForMember = async (member) => {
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

const getMemberVersionKey = (member) =>
  member?.updatedAt ? new Date(member.updatedAt).toISOString() : "no-ts";

export const getMemberSyncErrorReason = (memberId) => {
  if (!memberId) return "";
  return skippedMemberCache.get(String(memberId).trim())?.reason || "";
};

const markMemberSkipped = (memberId, versionKey, reason, logError = true) => {
  const prev = skippedMemberCache.get(memberId);
  skippedMemberCache.set(memberId, { versionKey, reason });
  if (logError && (!prev || prev.versionKey !== versionKey || prev.reason !== reason)) {
    console.warn(`[member-sync] Skipped member ${memberId}: ${reason}`);
  }
};

const syncSingleWebsiteMember = async (
  member,
  branchContext,
  { forceRetry = false, application = undefined } = {}
) => {
  const memberId = trimSlice(member?.memberId);
  const versionKey = getMemberVersionKey(member);

  if (!forceRetry && skippedMemberCache.get(memberId)?.versionKey === versionKey) {
    return "cached_skip";
  }

  const linkedApp =
    application !== undefined
      ? application
      : await findLinkedApplicationForMember(member);
  const mergedMember = mergeMemberWithApplication(member, linkedApp);
  const resolvedBranchId = matchCbsBranchId(
    mergedMember?.membershipDetails?.branch || mergedMember?.branch,
    branchContext?.activeBranches,
    branchContext?.defaultBranchId ?? null
  );

  const mapped = mapWebsiteMemberToCustomerPayload(mergedMember, resolvedBranchId);
  if (mapped.skipReason) {
    return "ineligible";
  }
  if (mapped.error) {
    markMemberSkipped(memberId, versionKey, mapped.error);
    return "failed";
  }

  const { payload } = mapped;

  try {
    if (payload.membershipPaymentId) {
      const paymentClash = await Customer.findOne({
        membershipPaymentId: payload.membershipPaymentId,
      })
        .select("_id customerCode membershipId")
        .lean();
      if (paymentClash) {
        markMemberSkipped(
          memberId,
          versionKey,
          `Payment UTR (${payload.membershipPaymentId}) already linked to customer ${paymentClash.customerCode}.`
        );
        return "failed";
      }
    }

    await assertUniqueCustomerIdentifiers({
      phone: payload.phone,
      email: payload.email,
      aadhaarNumber: payload.aadhaarNumber,
      panNumber: payload.panNumber,
    });

    const userEmailClash = await User.findOne({ email: payload.email })
      .select("_id")
      .lean();
    if (userEmailClash) {
      markMemberSkipped(
        memberId,
        versionKey,
        `Email (${payload.email}) is already registered to an existing CBS user account.`
      );
      return "failed";
    }
  } catch (err) {
    markMemberSkipped(memberId, versionKey, err.message || "Identifier conflict.");
    return "failed";
  }

  const temporaryPassword = generateTemporaryPortalPassword();
  const session = await mongoose.startSession();
  let createdCustomer = null;
  let alreadySynced = false;

  try {
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);

    await session.withTransaction(async () => {
      const existingCustomer = await Customer.findOne({
        membershipId: memberId,
      })
        .select("_id")
        .session(session)
        .lean();

      if (existingCustomer) {
        alreadySynced = true;
        return;
      }

      const [customer] = await Customer.create([payload], { session });
      const isAssociateMember =
        mergedMember?.role === "associate" ||
        /associate/i.test(String(mergedMember?.membershipType || ""));

      const [portalUser] = await User.create(
        [
          {
            name: customer.fullName,
            email: payload.email,
            password: passwordHash,
            role: "customer",
            isAssociate: isAssociateMember,
            ...(isAssociateMember ? { associateMemberId: memberId } : {}),
            websiteMember: member._id,
            customer: customer._id,
            status: "active",
            mustChangePassword: true,
          },
        ],
        { session }
      );

      customer.user = portalUser._id;
      await customer.save({ session });
      createdCustomer = customer;
    });
  } catch (err) {
    if (err?.code === 11000) {
      markMemberSkipped(
        memberId,
        versionKey,
        "Duplicate member, payment, phone, email, PAN, or Aadhaar detected."
      );
    } else {
      markMemberSkipped(
        memberId,
        versionKey,
        err?.message || "Database error during member sync."
      );
    }
    return "failed";
  } finally {
    await session.endSession();
  }

  if (alreadySynced || !createdCustomer) {
    return "already_synced";
  }

  skippedMemberCache.delete(memberId);

  const emailResult = await sendPortalTemporaryPasswordEmail({
    to: payload.email,
    customerName: createdCustomer.fullName,
    customerCode: createdCustomer.customerCode,
    temporaryPassword,
    isReset: false,
  });

  console.log(
    `[member-sync] Synced member ${memberId} -> customer ${createdCustomer.customerCode} (email: ${emailResult?.delivered ? "sent" : emailResult?.mode || "failed"})`
  );

  return "synced";
};

/**
 * Polls the shared `members` collection for active ₹200-paid Utkal Website members
 * that do not yet have a corresponding CBS Customer in `cbs.customers`, creates the
 * Customer + portal User (kycStatus="pending"), and emails one-time credentials.
 */
export const runMemberSyncJob = async () => {
  if (syncRunning) {
    return { alreadyRunning: true };
  }

  syncRunning = true;
  const summary = {
    scanned: 0,
    synced: 0,
    alreadySynced: 0,
    ineligible: 0,
    failed: 0,
    ranAt: new Date().toISOString(),
  };

  try {
    const existingCustomers = await Customer.find({
      membershipId: { $exists: true, $nin: [null, ""] },
    })
      .select("membershipId")
      .lean();
    const syncedMembershipIds = new Set(
      existingCustomers.map((c) => c.membershipId)
    );

    const branchContext = await loadBranchSyncContext();

    const cursor = WebsiteMember.find({ status: "active" })
      .sort({ createdAt: 1 })
      .lean()
      .cursor({ batchSize: 100 });

    for await (const member of cursor) {
      summary.scanned += 1;
      const memberId = trimSlice(member?.memberId);
      if (memberId && syncedMembershipIds.has(memberId)) {
        summary.alreadySynced += 1;
        continue;
      }

      const outcome = await syncSingleWebsiteMember(member, branchContext);
      if (outcome === "synced") {
        summary.synced += 1;
        if (memberId) syncedMembershipIds.add(memberId);
      } else if (outcome === "already_synced") {
        summary.alreadySynced += 1;
        if (memberId) syncedMembershipIds.add(memberId);
      } else if (outcome === "ineligible") {
        summary.ineligible += 1;
      } else {
        summary.failed += 1;
      }
    }
  } finally {
    syncRunning = false;
  }

  return summary;
};

export const syncWebsiteMemberById = async (idOrMemberId) => {
  const cleanId = trimSlice(idOrMemberId);
  if (!cleanId) {
    return { status: "not_found", reason: "Member identifier is required." };
  }

  const query = mongoose.isValidObjectId(cleanId)
    ? { $or: [{ _id: cleanId }, { memberId: cleanId }] }
    : { memberId: cleanId };

  const member = await WebsiteMember.findOne(query).lean();
  if (!member) {
    return { status: "not_found", reason: "Website member not found." };
  }

  const memberId = trimSlice(member.memberId);
  const existingCustomer = memberId
    ? await Customer.findOne({ membershipId: memberId })
        .select("_id customerCode kycStatus status")
        .lean()
    : null;

  if (existingCustomer) {
    return { status: "already_synced", customer: existingCustomer };
  }

  const branchContext = await loadBranchSyncContext();
  const linkedApp = await findLinkedApplicationForMember(member);
  const outcome = await syncSingleWebsiteMember(member, branchContext, {
    forceRetry: true,
    application: linkedApp,
  });

  if (outcome === "synced" || outcome === "already_synced") {
    const syncedCustomer = await Customer.findOne({ membershipId: memberId })
      .select("_id customerCode kycStatus status")
      .lean();
    return { status: outcome, customer: syncedCustomer };
  }

  if (outcome === "ineligible") {
    const merged = mergeMemberWithApplication(member, linkedApp);
    const mapped = mapWebsiteMemberToCustomerPayload(
      merged,
      branchContext.defaultBranchId
    );
    return {
      status: "ineligible",
      reason: mapped.skipReason || "Member is not eligible for CBS sync.",
    };
  }

  return {
    status: "failed",
    reason: getMemberSyncErrorReason(memberId) || "Failed to sync member.",
  };
};

const resolveSyncIntervalMs = () => {
  const raw = Number(process.env.MEMBER_SYNC_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= MIN_SYNC_INTERVAL_MS) {
    return raw;
  }
  return DEFAULT_SYNC_INTERVAL_MS;
};

export const startMemberSyncWorker = () => {
  if (workerStarted) return;
  if (String(process.env.MEMBER_SYNC_ENABLED || "").trim().toLowerCase() === "false") {
    console.log("[member-sync] Worker disabled via MEMBER_SYNC_ENABLED=false");
    return;
  }

  workerStarted = true;
  const intervalMs = resolveSyncIntervalMs();

  const startupTimer = setTimeout(() => {
    runMemberSyncJob().catch((err) =>
      console.error("[member-sync] Startup run failed:", err)
    );
  }, STARTUP_DELAY_MS);
  startupTimer.unref?.();

  const interval = setInterval(() => {
    runMemberSyncJob().catch((err) =>
      console.error("[member-sync] Scheduled run failed:", err)
    );
  }, intervalMs);
  interval.unref?.();

  console.log(`[member-sync] Worker scheduled every ${intervalMs}ms`);
};
