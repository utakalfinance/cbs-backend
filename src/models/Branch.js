import mongoose from "mongoose";

const branchSchema = new mongoose.Schema(
  {
    branchCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 20,
      match: [
        /^[A-Z0-9_-]+$/,
        "Branch code must contain only uppercase letters, numbers, hyphens, or underscores",
      ],
      index: true,
    },

    branchName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },

    ifscCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      match: [
        /^[A-Z]{4}0[A-Z0-9]{6}$/,
        "Please provide a valid 11-character IFSC code (e.g. NIDH0000001)",
      ],
      index: true,
    },

    micrCode: {
      type: String,
      trim: true,
      set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
      match: [/^\d{9}$/, "MICR code must be 9 digits"],
    },

    branchType: {
      type: String,
      enum: ["head_office", "regional", "urban", "semi_urban", "rural"],
      default: "urban",
      required: true,
    },

    isHeadOffice: {
      type: Boolean,
      default: false,
    },

    phone: {
      type: String,
      required: true,
      trim: true,
      match: [/^[6-9]\d{9}$/, "Please provide a valid 10-digit mobile number"],
    },

    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, "Please provide a valid email address"],
    },

    address: {
      line1: {
        type: String,
        required: true,
        trim: true,
        maxlength: 150,
      },
      city: {
        type: String,
        required: true,
        trim: true,
        maxlength: 80,
      },
      state: {
        type: String,
        required: true,
        trim: true,
        maxlength: 80,
      },
      pincode: {
        type: String,
        required: true,
        trim: true,
        match: [/^\d{6}$/, "PIN code must be 6 digits"],
      },
    },

    manager: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    openingDate: {
      type: Date,
      default: Date.now,
    },

    workingHours: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "09:30 AM - 04:30 PM (Mon-Sat)",
    },

    cashLimitPaise: {
      type: Number,
      min: 0,
      default: 500000000,
    },

    status: {
      type: String,
      enum: ["active", "inactive", "closed"],
      default: "active",
      index: true,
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
  { timestamps: true }
);

branchSchema.index({ branchName: 1 });
branchSchema.index({ "address.city": 1, "address.state": 1 });
branchSchema.index({ status: 1, branchType: 1 });

const Branch = mongoose.model("Branch", branchSchema, "cbs.branches");

export default Branch;
