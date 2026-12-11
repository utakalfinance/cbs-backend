import mongoose from "mongoose";

/**
 * Read-only model for the Utkal Finance website's shared `applications` collection.
 * Used to enrich synced members with branch, introducer, employee ID, witness,
 * declaration, and approval metadata that live on the application record.
 */
const websiteApplicationSchema = new mongoose.Schema(
  {
    applicationId: { type: String, trim: true },
    memberId: { type: String, trim: true },
    status: { type: String, trim: true },
    approvalStatus: { type: String, trim: true },
    role: { type: String, trim: true },
    personalDetails: { type: mongoose.Schema.Types.Mixed },
    contactDetails: { type: mongoose.Schema.Types.Mixed },
    addressDetails: { type: mongoose.Schema.Types.Mixed },
    nomineeDetails: { type: mongoose.Schema.Types.Mixed },
    membershipDetails: { type: mongoose.Schema.Types.Mixed },
    documentDetails: { type: mongoose.Schema.Types.Mixed },
    paymentDetails: { type: mongoose.Schema.Types.Mixed },
    witnessDetails: { type: mongoose.Schema.Types.Mixed },
    declarationDetails: { type: mongoose.Schema.Types.Mixed },
    submittedAt: { type: Date },
    reviewedAt: { type: Date },
  },
  {
    timestamps: true,
    autoIndex: false,
    strict: false,
  }
);

const WebsiteApplication =
  mongoose.models.WebsiteApplication ||
  mongoose.model("WebsiteApplication", websiteApplicationSchema, "applications");

export default WebsiteApplication;
