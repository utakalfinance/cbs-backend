import mongoose from "mongoose";
import Branch from "../models/Branch.js";
import Customer from "../models/Customer.js";
import {
  deleteEncryptedDocument,
  saveEncryptedDocument,
} from "../utils/documentStorage.js";
import {
  isValidAadhaar,
  isValidPan,
  maskDocumentNumber,
  validateOvdDocument,
} from "../utils/piiCrypto.js";
import {
  assertUniqueCustomerIdentifiers,
  generateTemporaryPortalPassword,
  validateCurrentAddressAndProof,
  validateCustomerTypeAndAge,
} from "../services/customerHelpers.service.js";

const MIN_MEMBERSHIP_FEE_INR = 200;

const getPortalLoginUrl = () =>
  `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/login`;

const formatOnboardingSummary = (customer) => ({
  customerId: String(customer._id),
  customerCode: customer.customerCode,
  membershipId: customer.membershipId,
  membershipStatus: customer.membershipStatus,
  membershipFeeAmount: customer.membershipFeeAmount,
  membershipPaymentId: customer.membershipPaymentId,
  status: customer.status,
  kycStatus: customer.kycStatus,
  portalEnabled: Boolean(customer.portalEnabled),
  portalLoginUrl: getPortalLoginUrl(),
});

const resolveOnboardingBranch = async (branchCode) => {
  if (branchCode && String(branchCode).trim()) {
    const branch = await Branch.findOne({
      branchCode: String(branchCode).trim().toUpperCase(),
      status: "active",
    })
      .select("_id")
      .lean();
    if (!branch) {
      const err = new Error("Active home branch not found for provided branchCode.");
      err.statusCode = 404;
      throw err;
    }
    return branch._id;
  }

  const headOffice = await Branch.findOne({ isHeadOffice: true, status: "active" })
    .select("_id")
    .lean();
  if (headOffice) return headOffice._id;

  const firstActive = await Branch.findOne({ status: "active" }).select("_id").lean();
  return firstActive ? firstActive._id : null;
};

/**
 * Idempotent onboarding endpoint called by the Utkal Finance website backend
 * after verifying a ₹200 membership payment.
 * Creates an active Customer + portal User with kycStatus="pending" and emails
 * a one-time temporary NetBanking password.
 */
export const onboardPaidMember = async (req, res) => {
  const {
    membershipId,
    paymentId,
    orderId = "",
    amountPaid,
    paidAt,
    branchCode,
    fullName,
    fatherOrSpouseName = "",
    dateOfBirth,
    gender,
    phone,
    email,
    address,
    currentAddress,
    occupation,
    annualIncomeRange,
    sourceOfFunds = "",
    taxIdType = "pan",
    panNumber,
    aadhaarNumber,
    kycDocumentType,
    kycDocumentNumber,
    kycDocumentExpiry,
    ovdCoversCurrentAddress,
    addressProof,
    customerType,
    guardian,
    communicationPreference,
    consentAccepted = true,
    kycDocuments = [],
  } = req.body || {};

  const cleanMembershipId = String(membershipId || "").trim();
  const cleanPaymentId = String(paymentId || "").trim();
  const parsedAmount = Number(amountPaid);

  if (!cleanMembershipId || !cleanPaymentId) {
    return res.status(400).json({
      success: false,
      message: "membershipId and paymentId are required.",
    });
  }

  if (!Number.isFinite(parsedAmount) || parsedAmount < MIN_MEMBERSHIP_FEE_INR) {
    return res.status(400).json({
      success: false,
      message: `Verified membership payment of at least ₹${MIN_MEMBERSHIP_FEE_INR} is required.`,
    });
  }

  // Idempotency check before validating duplicate phone/email
  const existingByMembership = await Customer.findOne({
    $or: [
      { membershipId: cleanMembershipId },
      { membershipPaymentId: cleanPaymentId },
    ],
  }).lean();

  if (existingByMembership) {
    if (
      existingByMembership.membershipId === cleanMembershipId &&
      existingByMembership.membershipPaymentId === cleanPaymentId
    ) {
      return res.status(200).json({
        success: true,
        alreadyOnboarded: true,
        message: "Member already onboarded to CBS.",
        data: formatOnboardingSummary(existingByMembership),
      });
    }
    return res.status(409).json({
      success: false,
      message: "Conflicting membershipId or paymentId already exists on another customer.",
    });
  }

  const normalizedPhone = String(phone || "").replace(/[\s-]/g, "");
  const normalizedEmail = String(email || "").trim().toLowerCase();

  if (!fullName?.trim() || !dateOfBirth || !normalizedPhone || !normalizedEmail) {
    return res.status(400).json({
      success: false,
      message: "fullName, dateOfBirth, phone, and email are required.",
    });
  }

  const dob = new Date(dateOfBirth);
  if (Number.isNaN(dob.getTime()) || dob >= new Date()) {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid dateOfBirth.",
    });
  }

  const { resolvedType: resolvedCustomerType, error: ageTypeError } =
    validateCustomerTypeAndAge({ customerType, dob, guardian });
  if (ageTypeError) {
    return res.status(400).json({
      success: false,
      message: ageTypeError,
    });
  }

  const resolvedTaxIdType = taxIdType === "form_60" ? "form_60" : "pan";
  const resolvedPanNumber =
    resolvedTaxIdType === "form_60" || !panNumber
      ? undefined
      : String(panNumber).trim().toUpperCase();

  let resolvedAadhaarNumber = aadhaarNumber
    ? String(aadhaarNumber).replace(/[\s-]/g, "")
    : undefined;
  let resolvedDocNumber = kycDocumentNumber ? String(kycDocumentNumber).trim() : "";

  if (kycDocumentType === "aadhaar") {
    if (resolvedDocNumber && !resolvedAadhaarNumber) {
      resolvedAadhaarNumber = resolvedDocNumber.replace(/[\s-]/g, "");
    } else if (resolvedAadhaarNumber && !resolvedDocNumber) {
      resolvedDocNumber = resolvedAadhaarNumber;
    }
  }

  if (resolvedAadhaarNumber && !isValidAadhaar(resolvedAadhaarNumber)) {
    return res.status(400).json({
      success: false,
      message: "Aadhaar number must be a valid 12-digit number with valid checksum.",
    });
  }

  if (resolvedPanNumber && !isValidPan(resolvedPanNumber)) {
    return res.status(400).json({
      success: false,
      message: "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F).",
    });
  }

  if (kycDocumentType || resolvedDocNumber) {
    const ovdError = validateOvdDocument(kycDocumentType, resolvedDocNumber);
    if (ovdError) {
      return res.status(400).json({
        success: false,
        message: ovdError,
      });
    }
  }

  let resolvedDocExpiry = null;
  if (["passport", "driving_license"].includes(kycDocumentType) && kycDocumentExpiry) {
    const exp = new Date(kycDocumentExpiry);
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    if (Number.isNaN(exp.getTime()) || exp < todayStart) {
      return res.status(400).json({
        success: false,
        message: "Primary OVD document expiry date must be today or in the future.",
      });
    }
    resolvedDocExpiry = exp;
  }

  const addressValidationError = validateCurrentAddressAndProof(
    currentAddress,
    ovdCoversCurrentAddress,
    addressProof
  );
  if (addressValidationError) {
    return res.status(400).json({
      success: false,
      message: addressValidationError,
    });
  }

  if (Array.isArray(kycDocuments) && kycDocuments.length > 6) {
    return res.status(400).json({
      success: false,
      message: "Maximum 6 KYC documents can be attached during onboarding.",
    });
  }

  try {
    await assertUniqueCustomerIdentifiers({
      phone: normalizedPhone,
      email: normalizedEmail,
      aadhaarNumber: resolvedAadhaarNumber,
      panNumber: resolvedPanNumber,
    });
  } catch (err) {
    return res.status(err.statusCode || 409).json({
      success: false,
      message: err.message,
    });
  }

  let resolvedHomeBranch = null;
  try {
    resolvedHomeBranch = await resolveOnboardingBranch(branchCode);
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      success: false,
      message: err.message,
    });
  }

  const savedStorageKeys = [];
  const session = await mongoose.startSession();
  let createdCustomer = null;

  try {
    await session.withTransaction(async () => {
      const now = new Date();
      const paidDate = paidAt ? new Date(paidAt) : now;

      const [customer] = await Customer.create(
        [
          {
            fullName: fullName.trim(),
            fatherOrSpouseName,
            dateOfBirth: dob,
            gender: gender || undefined,
            phone: normalizedPhone,
            email: normalizedEmail,
            address,
            currentAddress,
            occupation,
            taxIdType: resolvedTaxIdType,
            aadhaarNumber: resolvedAadhaarNumber,
            panNumber: resolvedPanNumber,
            kycDocumentType: kycDocumentType || undefined,
            kycDocumentNumber: resolvedDocNumber,
            kycDocumentExpiry: resolvedDocExpiry,
            ovdCoversCurrentAddress:
              ovdCoversCurrentAddress === undefined
                ? true
                : Boolean(ovdCoversCurrentAddress),
            addressProof,
            homeBranch: resolvedHomeBranch,
            customerType: resolvedCustomerType,
            annualIncomeRange: annualIncomeRange || undefined,
            sourceOfFunds,
            communicationPreference: communicationPreference || undefined,
            guardian,
            consentAccepted: Boolean(consentAccepted),
            consentAcceptedAt: consentAccepted ? now : null,
            status: "pending_approval",
            approvalStatus: "pending",
            approvedAt: null,
            statusReason: "Onboarded via Utkal Finance membership payment — awaiting KYC verification",
            kycStatus: "pending",
            portalEnabled: false,
            membershipId: cleanMembershipId,
            membershipStatus: "active",
            membershipFeeAmount: parsedAmount,
            membershipPaymentId: cleanPaymentId,
            membershipOrderId: String(orderId || "").trim(),
            membershipPaidAt: Number.isNaN(paidDate.getTime()) ? now : paidDate,
            membershipSource: "utkal_website",
            createdBy: null,
          },
        ],
        { session }
      );

      if (Array.isArray(kycDocuments) && kycDocuments.length > 0) {
        for (const docItem of kycDocuments) {
          if (!docItem?.docCategory || !docItem?.docType || !docItem?.contentBase64) {
            const err = new Error(
              "Each KYC document requires docCategory, docType, and contentBase64."
            );
            err.statusCode = 400;
            throw err;
          }
          const stored = await saveEncryptedDocument({
            category: "kyc-documents",
            entityCode: customer.customerCode,
            fileName: docItem.fileName || `${docItem.docType}.jpg`,
            mimeType: docItem.mimeType,
            contentBase64: docItem.contentBase64,
          });
          savedStorageKeys.push(stored.storageKey);

          customer.kycDocuments.push({
            docCategory: docItem.docCategory,
            docType: docItem.docType,
            maskedNumber: docItem.documentNumber
              ? maskDocumentNumber(docItem.documentNumber)
              : String(docItem.maskedNumber || "").trim(),
            fileName: stored.fileName,
            mimeType: stored.mimeType,
            storageKey: stored.storageKey,
            uploadedBy: null,
            uploadedAt: now,
            reviewStatus: "pending",
          });
        }
      }

      await customer.save({ session });
      createdCustomer = customer;
    });

    res.locals.auditMetadata = {
      membershipId: cleanMembershipId,
      customerCode: createdCustomer.customerCode,
      emailSent: false,
      portalProvisioned: false,
    };

    return res.status(201).json({
      success: true,
      alreadyOnboarded: false,
      message:
        "Member onboarded as active customer with pending KYC. NetBanking credentials will be issued after KYC verification.",
      data: {
        ...formatOnboardingSummary(createdCustomer),
        emailSent: false,
        emailReason: "Deferred until KYC verification",
      },
    });
  } catch (error) {
    for (const key of savedStorageKeys) {
      await deleteEncryptedDocument(key);
    }

    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Duplicate member, payment, phone, email, PAN, or Aadhaar detected.",
      });
    }

    return res.status(error?.statusCode || 500).json({
      success: false,
      message: error?.message || "Failed to onboard paid member.",
    });
  } finally {
    await session.endSession();
  }
};

/**
 * Allows the Utkal Finance website backend to verify whether a membershipId
 * has already synced to CBS and check current KYC / portal status.
 */
export const getMemberOnboardingStatus = async (req, res) => {
  const cleanMembershipId = String(req.params.membershipId || "").trim();
  if (!cleanMembershipId) {
    return res.status(400).json({
      success: false,
      message: "membershipId parameter is required.",
    });
  }

  const customer = await Customer.findOne({ membershipId: cleanMembershipId }).lean();
  if (!customer) {
    return res.status(404).json({
      success: false,
      message: "Member not yet synced to CBS.",
    });
  }

  return res.status(200).json({
    success: true,
    data: formatOnboardingSummary(customer),
  });
};
