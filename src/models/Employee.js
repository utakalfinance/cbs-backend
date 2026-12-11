import mongoose from "mongoose";

const employeeDocumentSchema = new mongoose.Schema(
  {
    documentType: { type: String, required: true, trim: true, maxlength: 60 },
    documentNumber: { type: String, required: true, trim: true, maxlength: 80 },
    verified: { type: Boolean, default: false },
  },
  { _id: false }
);

const employeeSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },

    employeeId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: 30,
      index: true,
    },

    fullName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    phone: {
      type: String,
      required: true,
      trim: true,
      match: [/^[6-9]\d{9}$/, "Please provide a valid 10-digit mobile number"],
    },

    designation: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },

    department: {
      type: String,
      enum: [
        "operations",
        "cash_teller",
        "loans",
        "accounts",
        "audit_compliance",
        "administration",
      ],
      default: "operations",
      required: true,
    },

    branchCode: {
      type: String,
      uppercase: true,
      trim: true,
      default: "MAIN",
      index: true,
    },

    branchName: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "Main Branch",
    },

    role: {
      type: String,
      enum: [
        "super_admin",
        "branch_manager",
        "cashier",
        "employee",
        "auditor",
      ],
      required: true,
    },

    joiningDate: {
      type: Date,
      default: Date.now,
    },

    employmentStatus: {
      type: String,
      enum: ["active", "on_leave", "suspended", "inactive"],
      default: "active",
      index: true,
    },

    address: {
      line1: { type: String, trim: true, maxlength: 150, default: "" },
      city: { type: String, trim: true, maxlength: 80, default: "" },
      state: { type: String, trim: true, maxlength: 80, default: "" },
      pincode: {
        type: String,
        trim: true,
        set: (v) => (v && String(v).trim() ? String(v).trim() : undefined),
        match: [/^\d{6}$/, "PIN code must be 6 digits"],
      },
    },

    documents: {
      type: [employeeDocumentSchema],
      default: [],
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

employeeSchema.index({ fullName: 1 });
employeeSchema.index({ department: 1, employmentStatus: 1 });

const Employee = mongoose.model("Employee", employeeSchema, "cbs.employees");

export default Employee;
