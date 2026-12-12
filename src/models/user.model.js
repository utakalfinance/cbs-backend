
import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    password: {
      type: String,
      required: true,
      minlength: 6,
      select: false,
    },

    employeeId: {
      type: String,
      unique: true,
      sparse: true,
    },

    branchCode: {
      type: String,
      uppercase: true,
      trim: true,
      default: "",
    },

    role: {
      type: String,
      enum: [
        "super_admin",
        "branch_manager",
        "cashier",
        "employee",
        "auditor",
        "associate",
        "customer",
      ],
      default: "employee",
      required: true,
    },

    associateMemberId: {
      type: String,
      uppercase: true,
      trim: true,
      default: undefined,
      sparse: true,
    },

    isAssociate: {
      type: Boolean,
      default: false,
    },

    websiteMember: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WebsiteMember",
      default: null,
    },

    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      unique: true,
      sparse: true,
      default: undefined,
    },

    status: {
      type: String,
      enum: ["active", "inactive", "locked"],
      default: "active",
    },

    mustChangePassword: {
      type: Boolean,
      default: false,
    },

    failedLoginAttempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    lockedUntil: {
      type: Date,
      default: null,
    },

    tokenVersion: {
      type: Number,
      default: 0,
    },

    lastLogin: {
      type: Date,
      default: null,
    },

    lastActiveAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const User = mongoose.model("User", userSchema, "cbs.users");

export default User;
