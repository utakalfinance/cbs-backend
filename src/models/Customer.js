import mongoose from "mongoose";
import { randomUUID } from "crypto";
import {
  encryptPii,
  hashPii,
  isEncryptedPii,
  isValidAadhaar,
  isValidPan,
  maskAadhaar,
  maskDocumentNumber,
  maskPan,
} from "../utils/piiCrypto.js";

const addressSubSchema = new mongoose.Schema(
  {
    line1: { type: String, trim: true, maxlength: 150 },
    line2: { type: String, trim: true, maxlength: 150 },
    city: { type: String, trim: true, maxlength: 80 },
    state: { type: String, trim: true, maxlength: 80 },
    pincode: {
      type: String,
      trim: true,
      match: [/^\d{6}$/, "PIN code must be 6 digits"],
    },
  },
  { _id: false }
);

const kycDocumentSubSchema = new mongoose.Schema(
  {
    docCategory: {
      type: String,
      enum: ["identity", "address", "photo", "signature", "income", "other"],
      required: true,
    },
    docType: {
      type: String,
      enum: [
        "aadhaar",
        "pan",
        "passport",
        "voter_id",
        "driving_license",
        "nrega_job_card",
        "npr_letter",
        "utility_bill",
        "bank_statement",
        "rent_agreement",
        "photo",
        "signature",
        "other",
      ],
      required: true,
    },
    maskedNumber: { type: String, trim: true, default: "" },
    fileName: { type: String, trim: true, maxlength: 200, default: "" },
    mimeType: { type: String, trim: true, maxlength: 100, default: "" },
    storageKey: { type: String, trim: true, maxlength: 300, required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    uploadedAt: { type: Date, default: Date.now },
    reviewStatus: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      default: "pending",
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewedAt: { type: Date, default: null },
    rejectionReason: { type: String, trim: true, maxlength: 300, default: "" },
  },
  { _id: true }
);

const kycHistorySubSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      required: true,
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: Date.now },
    reason: { type: String, trim: true, maxlength: 300, default: "" },
    kycMode: { type: String, trim: true, default: "" },
  },
  { _id: false }
);

const customerSchema = new mongoose.Schema(
  {
    customerCode: {
      type: String,
      unique: true,
      default: () => `CUS-${randomUUID().slice(0, 8).toUpperCase()}`,
    },

    homeBranch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
      index: true,
    },

    customerType: {
      type: String,
      enum: [
        "individual",
        "minor",
        "senior_citizen",
        "staff",
        "corporate",
      ],
      default: "individual",
      index: true,
    },

    guardian: {
      name: { type: String, trim: true, maxlength: 100, default: "" },
      relationship: {
        type: String,
        enum: ["", "father", "mother", "legal_guardian", "other"],
        default: "",
      },
      phone: {
        type: String,
        trim: true,
        set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
        match: [/^[6-9]\d{9}$/, "Guardian phone must be a valid 10-digit mobile number"],
      },
      customer: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Customer",
        default: null,
      },
      kycDocumentType: {
        type: String,
        set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
        enum: ["aadhaar", "pan", "passport", "voter_id", "driving_license"],
      },
      kycDocumentMasked: { type: String, trim: true, default: "" },
    },

    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },

    fatherOrSpouseName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "",
    },

    dateOfBirth: {
      type: Date,
      required: true,
    },

    gender: {
      type: String,
      enum: ["male", "female", "other"],
    },

    phone: {
      type: String,
      required: true,
      trim: true,
      match: [/^[6-9]\d{9}$/, "Phone must be a valid 10-digit Indian mobile number"],
    },

    phoneHash: {
      type: String,
      unique: true,
      sparse: true,
      select: false,
    },

    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      set: (v) => (v && String(v).trim() ? String(v).trim().toLowerCase() : undefined),
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please provide a valid email address"],
    },

    communicationPreference: {
      type: String,
      enum: ["both", "sms", "email", "none"],
      default: "both",
    },

    address: addressSubSchema,

    currentAddress: {
      sameAsPermanent: { type: Boolean, default: true },
      line1: { type: String, trim: true, maxlength: 150 },
      line2: { type: String, trim: true, maxlength: 150 },
      city: { type: String, trim: true, maxlength: 80 },
      state: { type: String, trim: true, maxlength: 80 },
      pincode: {
        type: String,
        trim: true,
        set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
        match: [/^\d{6}$/, "PIN code must be 6 digits"],
      },
      residenceType: {
        type: String,
        enum: ["", "owned", "rented", "parental", "company_provided", "other"],
        default: "",
      },
      yearsAtCurrentAddress: {
        type: Number,
        min: 0,
        max: 120,
        default: null,
      },
    },

    occupation: {
      type: String,
      trim: true,
      maxlength: 100,
    },

    annualIncomeRange: {
      type: String,
      enum: ["", "below_1l", "1l_to_5l", "5l_to_10l", "10l_to_25l", "above_25l"],
      default: "",
    },

    sourceOfFunds: {
      type: String,
      trim: true,
      maxlength: 150,
      default: "",
    },

    riskCategory: {
      type: String,
      enum: ["low", "medium", "high"],
      default: "low",
      index: true,
    },

    pepFlag: {
      type: Boolean,
      default: false,
    },

    nationality: {
      type: String,
      trim: true,
      maxlength: 60,
      default: "Indian",
    },

    taxResidencyCountry: {
      type: String,
      uppercase: true,
      trim: true,
      maxlength: 10,
      default: "IN",
    },

    aadhaarNumber: {
      type: String,
      trim: true,
      set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
      validate: {
        validator: (v) => !v || isEncryptedPii(v) || isValidAadhaar(v),
        message: "Aadhaar number must be a valid 12-digit number with valid checksum",
      },
    },

    aadhaarMasked: {
      type: String,
      trim: true,
      default: "",
    },

    aadhaarHash: {
      type: String,
      unique: true,
      sparse: true,
      select: false,
    },

    taxIdType: {
      type: String,
      enum: ["pan", "form_60"],
      default: "pan",
    },

    panNumber: {
      type: String,
      trim: true,
      set: (v) => {
        if (!v || !String(v).trim()) return undefined;
        const trimmed = String(v).trim();
        return isEncryptedPii(trimmed) ? trimmed : trimmed.toUpperCase();
      },
      validate: {
        validator: (v) => !v || isEncryptedPii(v) || isValidPan(v),
        message: "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F)",
      },
    },

    panMasked: {
      type: String,
      trim: true,
      default: "",
    },

    panHash: {
      type: String,
      unique: true,
      sparse: true,
      select: false,
    },

    kycDocumentType: {
      type: String,
      set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
      enum: [
        "aadhaar",
        "passport",
        "voter_id",
        "driving_license",
        "nrega_job_card",
        "npr_letter",
      ],
    },

    kycDocumentNumber: {
      type: String,
      trim: true,
      maxlength: 250,
      default: "",
    },

    kycDocumentMasked: {
      type: String,
      trim: true,
      default: "",
    },

    kycDocumentExpiry: {
      type: Date,
      default: null,
    },

    ovdCoversCurrentAddress: {
      type: Boolean,
      default: true,
    },

    addressProof: {
      docType: {
        type: String,
        enum: ["", "utility_bill", "bank_statement", "rent_agreement", "property_tax", "other"],
        default: "",
      },
      maskedNumber: { type: String, trim: true, maxlength: 60, default: "" },
    },

    kycMode: {
      type: String,
      enum: ["", "in_person", "e_kyc", "video_kyc", "ckyc"],
      default: "",
    },

    kycDocuments: {
      type: [kycDocumentSubSchema],
      default: [],
    },

    kycStatus: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      default: "pending",
      index: true,
    },

    kycVerifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    kycVerifiedAt: {
      type: Date,
      default: null,
    },

    kycNextReviewDate: {
      type: Date,
      default: null,
    },

    kycRejectionReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    kycHistory: {
      type: [kycHistorySubSchema],
      default: [],
    },

    status: {
      type: String,
      enum: [
        "pending_approval",
        "active",
        "inactive",
        "dormant",
        "frozen",
        "deceased",
        "closed",
      ],
      default: "active",
      index: true,
    },

    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "approved",
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    approvedAt: {
      type: Date,
      default: null,
    },

    statusReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },

    statusChangedAt: {
      type: Date,
      default: null,
    },

    statusChangedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    consentAccepted: {
      type: Boolean,
      default: false,
    },

    consentAcceptedAt: {
      type: Date,
      default: null,
    },

    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },

    portalEnabled: {
      type: Boolean,
      default: false,
    },

    membershipId: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },

    membershipStatus: {
      type: String,
      enum: ["none", "pending", "active", "suspended"],
      default: "none",
      index: true,
    },

    membershipFeeAmount: {
      type: Number,
      min: 0,
      default: 0,
    },

    membershipPaymentId: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },

    membershipOrderId: {
      type: String,
      trim: true,
      default: "",
    },

    membershipPaidAt: {
      type: Date,
      default: null,
    },

    membershipSource: {
      type: String,
      enum: ["", "utkal_website", "branch"],
      default: "",
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  { timestamps: true }
);

customerSchema.index({ fullName: 1 });
customerSchema.index({ phone: 1 });
customerSchema.index({ homeBranch: 1, status: 1, kycStatus: 1 });

/**
 * Encrypt PII fields and derive masked + blind-index hash values consistently.
 */
const applyPiiProtectionToPayload = (target, unsetTarget = null) => {
  if ("phone" in target && target.phone) {
    target.phoneHash = hashPii(target.phone, "phone");
  }

  if ("aadhaarNumber" in target) {
    if (target.aadhaarNumber) {
      const raw = String(target.aadhaarNumber).trim();
      if (!isEncryptedPii(raw) && !isValidAadhaar(raw)) {
        const err = new mongoose.Error.ValidationError();
        err.addError(
          "aadhaarNumber",
          new mongoose.Error.ValidatorError({
            path: "aadhaarNumber",
            message: "Aadhaar number must be a valid 12-digit number with valid checksum",
            value: raw,
          })
        );
        throw err;
      }
      target.aadhaarMasked = maskAadhaar(raw);
      target.aadhaarHash = hashPii(raw, "aadhaar");
      target.aadhaarNumber = encryptPii(raw);
    } else if (unsetTarget) {
      delete target.aadhaarNumber;
      target.aadhaarMasked = "";
      unsetTarget.aadhaarNumber = "";
      unsetTarget.aadhaarHash = "";
    }
  }

  if ("panNumber" in target) {
    if (target.panNumber) {
      const raw = String(target.panNumber).trim();
      const normalized = isEncryptedPii(raw) ? raw : raw.toUpperCase();
      if (!isEncryptedPii(normalized) && !isValidPan(normalized)) {
        const err = new mongoose.Error.ValidationError();
        err.addError(
          "panNumber",
          new mongoose.Error.ValidatorError({
            path: "panNumber",
            message: "PAN number must follow valid Indian PAN format (e.g. ABCDE1234F)",
            value: raw,
          })
        );
        throw err;
      }
      target.panMasked = maskPan(normalized);
      target.panHash = hashPii(normalized, "pan");
      target.panNumber = encryptPii(normalized);
    } else if (unsetTarget) {
      delete target.panNumber;
      target.panMasked = "";
      unsetTarget.panNumber = "";
      unsetTarget.panHash = "";
    }
  }

  if ("kycDocumentNumber" in target) {
    if (target.kycDocumentNumber && String(target.kycDocumentNumber).trim()) {
      const raw = String(target.kycDocumentNumber).trim();
      target.kycDocumentMasked = maskDocumentNumber(raw);
      target.kycDocumentNumber = encryptPii(raw);
    } else {
      target.kycDocumentNumber = "";
      target.kycDocumentMasked = "";
    }
  }
};

customerSchema.pre("save", function () {
  if (this.isModified("phone") || (!this.phoneHash && this.phone)) {
    this.phoneHash = hashPii(this.phone, "phone");
  }

  if (this.isModified("aadhaarNumber") || (this.aadhaarNumber && !this.aadhaarHash)) {
    if (this.aadhaarNumber) {
      this.aadhaarMasked = maskAadhaar(this.aadhaarNumber);
      this.aadhaarHash = hashPii(this.aadhaarNumber, "aadhaar");
      this.aadhaarNumber = encryptPii(this.aadhaarNumber);
    } else {
      this.aadhaarMasked = "";
      this.aadhaarHash = undefined;
    }
  }

  if (this.isModified("panNumber") || (this.panNumber && !this.panHash)) {
    if (this.panNumber) {
      this.panMasked = maskPan(this.panNumber);
      this.panHash = hashPii(this.panNumber, "pan");
      this.panNumber = encryptPii(this.panNumber);
    } else {
      this.panMasked = "";
      this.panHash = undefined;
    }
  }

  if (
    this.isModified("kycDocumentNumber") ||
    (this.kycDocumentNumber && !this.kycDocumentMasked)
  ) {
    if (this.kycDocumentNumber) {
      this.kycDocumentMasked = maskDocumentNumber(this.kycDocumentNumber);
      this.kycDocumentNumber = encryptPii(this.kycDocumentNumber);
    } else {
      this.kycDocumentMasked = "";
    }
  }
});

customerSchema.pre("findOneAndUpdate", function () {
  const update = this.getUpdate() || {};
  const setTarget = update.$set || update;
  update.$unset = update.$unset || {};

  applyPiiProtectionToPayload(setTarget, update.$unset);

  if (Object.keys(update.$unset).length === 0) {
    delete update.$unset;
  }
  this.setUpdate(update);
});

const Customer = mongoose.model("Customer", customerSchema, "cbs.customers");

export default Customer;
