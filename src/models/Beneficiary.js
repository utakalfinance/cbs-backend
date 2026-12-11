import mongoose from "mongoose";

const beneficiarySchema = new mongoose.Schema(
  {
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },

    beneficiaryName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },

    nickname: {
      type: String,
      trim: true,
      maxlength: 60,
      default: "",
    },

    transferChannel: {
      type: String,
      enum: ["internal", "neft", "rtgs", "imps", "upi"],
      required: true,
    },

    internalAccount: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Account",
      default: null,
    },

    accountNumber: {
      type: String,
      trim: true,
      maxlength: 34,
      default: "",
    },

    ifscCode: {
      type: String,
      uppercase: true,
      trim: true,
      maxlength: 15,
      default: "",
    },

    bankName: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },

    upiId: {
      type: String,
      lowercase: true,
      trim: true,
      maxlength: 100,
      default: "",
    },

    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
      index: true,
    },

    coolingPeriodEndsAt: {
      type: Date,
      default: null,
    },

    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    verifiedAt: {
      type: Date,
      default: null,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

beneficiarySchema.pre("validate", function () {
  if (this.transferChannel === "internal") {
    if (!this.internalAccount) {
      this.invalidate(
        "internalAccount",
        "Internal account is required for internal beneficiaries"
      );
    }
    return;
  }

  if (this.transferChannel === "upi") {
    const cleanUpi = this.upiId?.trim() || "";
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(cleanUpi)) {
      this.invalidate("upiId", "Valid UPI ID (e.g. name@bank) is required for UPI beneficiaries");
    }
    return;
  }

  if (!this.accountNumber?.trim()) {
    this.invalidate(
      "accountNumber",
      "Account number is required for NEFT/RTGS/IMPS beneficiaries"
    );
  }
  if (!this.ifscCode?.trim() || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(this.ifscCode.trim())) {
    this.invalidate(
      "ifscCode",
      "Valid 11-character IFSC code (e.g. SBIN0001234) is required for NEFT/RTGS/IMPS beneficiaries"
    );
  }
  if (!this.bankName?.trim()) {
    this.invalidate(
      "bankName",
      "Bank name is required for NEFT/RTGS/IMPS beneficiaries"
    );
  }
});

beneficiarySchema.index({ customer: 1, status: 1, createdAt: -1 });

const Beneficiary = mongoose.model(
  "Beneficiary",
  beneficiarySchema,
  "cbs.beneficiaries"
);

export default Beneficiary;
