import mongoose from "mongoose";

const preventMutation = function () {
  throw new Error("Audit logs are immutable and cannot be modified or deleted");
};

const auditLogSchema = new mongoose.Schema(
  {
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      immutable: true,
      index: true,
    },

    actorName: {
      type: String,
      trim: true,
      default: "Anonymous",
      immutable: true,
    },

    actorEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
      immutable: true,
    },

    actorRole: {
      type: String,
      trim: true,
      default: "anonymous",
      immutable: true,
      index: true,
    },

    actorEmployeeId: {
      type: String,
      trim: true,
      default: "",
      immutable: true,
    },

    module: {
      type: String,
      enum: [
        "auth",
        "customers",
        "members",
        "accounts",
        "transactions",
        "deposits",
        "withdrawals",
        "transfers",
        "beneficiaries",
        "gl",
        "term_deposits",
        "loans",
        "employees",
        "branches",
        "reports",
        "audit",
        "settings",
        "portal",
        "integrations",
        "system",
      ],
      default: "system",
      required: true,
      immutable: true,
      index: true,
    },

    action: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      maxlength: 120,
      immutable: true,
      index: true,
    },

    method: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      immutable: true,
    },

    path: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
      immutable: true,
    },

    targetId: {
      type: String,
      trim: true,
      default: "",
      immutable: true,
      index: true,
    },

    statusCode: {
      type: Number,
      required: true,
      immutable: true,
    },

    outcome: {
      type: String,
      enum: ["success", "failure", "denied"],
      required: true,
      immutable: true,
      index: true,
    },

    summary: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      immutable: true,
    },

    ipAddress: {
      type: String,
      trim: true,
      default: "",
      immutable: true,
    },

    userAgent: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
      immutable: true,
    },

    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      immutable: true,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ module: 1, outcome: 1, createdAt: -1 });
auditLogSchema.index({ actor: 1, createdAt: -1 });

auditLogSchema.pre(
  ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne"],
  preventMutation
);

const AuditLog = mongoose.model("AuditLog", auditLogSchema, "cbs.auditlogs");

export default AuditLog;
