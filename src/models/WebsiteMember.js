import mongoose from "mongoose";

/**
 * Read/status-update model for the Utkal Finance website's shared `members` collection.
 * Uses `autoIndex: false` and `strict: false` so CBS never alters website indexes or
 * drops unfamiliar website fields.
 */
const websiteMemberSchema = new mongoose.Schema(
  {
    memberId: {
      type: String,
      trim: true,
    },
    applicationId: {
      type: mongoose.Schema.Types.ObjectId,
    },
    applicationRefId: {
      type: String,
      trim: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
    },
    name: {
      type: String,
      trim: true,
    },
    email: {
      type: String,
      lowercase: true,
      trim: true,
    },
    mobile: {
      type: String,
      trim: true,
    },
    membershipType: {
      type: String,
      trim: true,
    },
    role: {
      type: String,
      trim: true,
    },
    membershipAmount: {
      type: Number,
    },
    numberOfShares: {
      type: Number,
    },
    shareValue: {
      type: Number,
    },
    processingFee: {
      type: Number,
    },
    totalContribution: {
      type: Number,
    },
    status: {
      type: String,
      trim: true,
    },
    joiningDate: {
      type: Date,
    },
    credentialsEmailStatus: {
      type: String,
      trim: true,
    },
    personalDetails: {
      title: { type: String, trim: true },
      firstName: { type: String, trim: true },
      middleName: { type: String, trim: true },
      lastName: { type: String, trim: true },
      relationshipPrefix: { type: String, trim: true },
      fatherLegalName: { type: String, trim: true },
      dob: { type: String, trim: true },
      age: { type: String, trim: true },
      gender: { type: String, trim: true },
      maritalStatus: { type: String, trim: true },
      education: { type: String, trim: true },
      religion: { type: String, trim: true },
      category: { type: String, trim: true },
      occupation: { type: String, trim: true },
      pan: { type: String, trim: true },
    },
    contactDetails: {
      mobile: { type: String, trim: true },
      altMobile: { type: String, trim: true },
      email: { type: String, lowercase: true, trim: true },
    },
    addressDetails: {
      address1: { type: String, trim: true },
      address2: { type: String, trim: true },
      villageTown: { type: String, trim: true },
      district: { type: String, trim: true },
      state: { type: String, trim: true },
      pincode: { type: String, trim: true },
      country: { type: String, trim: true },
      sameAsResidential: { type: Boolean, default: true },
      commAddress1: { type: String, trim: true },
      commAddress2: { type: String, trim: true },
      commVillageTown: { type: String, trim: true },
      commDistrict: { type: String, trim: true },
      commState: { type: String, trim: true },
      commPincode: { type: String, trim: true },
      commCountry: { type: String, trim: true },
    },
    nomineeDetails: {
      fullName: { type: String, trim: true },
      relationship: { type: String, trim: true },
      dob: { type: String, trim: true },
      mobile: { type: String, trim: true },
      address: { type: String, trim: true },
      sameAsApplicant: { type: Boolean, default: true },
      isMinor: { type: Boolean, default: false },
      guardianName: { type: String, trim: true },
      guardianRelationship: { type: String, trim: true },
    },
    membershipDetails: {
      membershipType: { type: String, trim: true },
      membershipAmount: { type: String },
      preferredCommunication: { type: String },
      numberOfShares: { type: Number },
      shareValue: { type: Number },
      processingFee: { type: Number },
      totalContribution: { type: Number },
    },
    documentDetails: {
      idProofType: { type: String, trim: true },
      idProofNumber: { type: String, trim: true },
      idProofUrl: { type: String, trim: true },
      addressProofType: { type: String, trim: true },
      addressProofNumber: { type: String, trim: true },
      addressProofUrl: { type: String, trim: true },
      photoUrl: { type: String, trim: true },
      signatureUrl: { type: String, trim: true },
      paymentReceiptUrl: { type: String, trim: true },
      additionalDocuments: [
        {
          documentType: { type: String, trim: true },
          documentName: { type: String, trim: true },
          documentUrl: { type: String, trim: true },
          uploadedAt: { type: Date },
        },
      ],
    },
    paymentDetails: {
      method: { type: String, trim: true },
      amount: { type: Number },
      utrNumber: { type: String, trim: true },
      receiptUrl: { type: String, trim: true },
      paidAt: { type: Date },
    },
  },
  {
    timestamps: true,
    autoIndex: false,
    strict: false,
  }
);

const WebsiteMember =
  mongoose.models.WebsiteMember ||
  mongoose.model("WebsiteMember", websiteMemberSchema, "members");

export default WebsiteMember;
