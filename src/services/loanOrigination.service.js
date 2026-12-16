import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import LoanProduct from "../models/LoanProduct.js";
import Transaction from "../models/Transaction.js";
import { postJournalEntry } from "./gl.service.js";
import { LedgerError } from "./ledger.service.js";
import { scheduleTransactionAlertEmails } from "./transactionNotification.service.js";
import { notifyLoanEvent } from "./productNotification.service.js";
import {
  assessLoanEligibility,
  calculateReducingBalanceEMI,
  estimateTenureMonths,
  LOAN_TYPE_ALLOWED_FREQUENCIES,
  REPAYMENT_FREQUENCIES,
} from "./loanCalc.service.js";
import {
  LOAN_POPULATE,
  loadSystemGLByCodes,
  parseOriginationDetails,
  refreshLoanDpdState,
} from "./loanHelpers.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import {
  deleteEncryptedDocument,
  readEncryptedDocument,
  saveEncryptedDocument,
} from "../utils/documentStorage.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const applyLoanApplication = async ({ body, user }) => {
  const savedStorageKeys = [];
  try {
    const {
      customerId,
      loanProductId,
      loanType,
      repaymentFrequency,
      installmentsCount,
      groupName = "",
      groupMemberIds = [],
      disbursementAccountId,
      principalAmount,
      interestRate,
      tenureMonths,
      processingFeePercent = 1.0,
      latePenaltyRatePerMonth = 2.0,
      foreclosureChargePercent = 2.0,
      monthlyIncome,
      existingMonthlyObligations = 0,
      purpose,
      collateralDetails,
      employmentProfile,
      guarantor,
      collateral,
      autoDebitEnabled = false,
      documents = [],
    } = body;

    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      throw new LedgerError("Valid customer ID is required", 400);
    }
    if (loanProductId && !mongoose.Types.ObjectId.isValid(loanProductId)) {
      throw new LedgerError("Invalid loan product ID", 400);
    }

    let principalPaise;
    let monthlyIncomePaise;
    let existingObligationsPaise = 0;

    try {
      principalPaise = rupeesToPaise(principalAmount);
      monthlyIncomePaise = rupeesToPaise(monthlyIncome);
      if (Number(existingMonthlyObligations) > 0) {
        existingObligationsPaise = rupeesToPaise(existingMonthlyObligations);
      }
    } catch (err) {
      throw new LedgerError(err.message, 400);
    }

    const parsedInstallments = Number.parseInt(
      installmentsCount ?? tenureMonths,
      10
    );

    const [customer, product] = await Promise.all([
      Customer.findOne({ _id: customerId, status: "active" }),
      loanProductId
        ? LoanProduct.findOne({ _id: loanProductId, status: "active" })
        : Promise.resolve(null),
    ]);

    if (!customer) {
      throw new LedgerError("Active customer not found", 404);
    }
    if (customer.membershipStatus !== "active") {
      throw new LedgerError(
        "Active paid membership (₹200) is required before applying for a loan",
        400
      );
    }
    if (customer.kycStatus !== "verified") {
      throw new LedgerError(
        "Customer KYC must be verified before applying for a loan",
        400
      );
    }
    if (loanProductId && !product) {
      throw new LedgerError("Active loan product not found", 404);
    }

    const resolvedLoanType = String(loanType || product?.loanType || "")
      .trim()
      .toLowerCase();
    if (!["personal", "group", "business"].includes(resolvedLoanType)) {
      throw new LedgerError(
        "Loan type must be personal, group, or business.",
        400
      );
    }

    const allowedFrequencies =
      LOAN_TYPE_ALLOWED_FREQUENCIES[resolvedLoanType] || ["monthly"];
    const resolvedFrequency = String(repaymentFrequency || allowedFrequencies[0])
      .trim()
      .toLowerCase();

    if (
      !REPAYMENT_FREQUENCIES.includes(resolvedFrequency) ||
      !allowedFrequencies.includes(resolvedFrequency)
    ) {
      throw new LedgerError(
        `Invalid repayment frequency '${resolvedFrequency}' for ${resolvedLoanType} loan. Allowed: ${allowedFrequencies.join(", ")}.`,
        400
      );
    }

    if (
      !Number.isInteger(parsedInstallments) ||
      parsedInstallments < 1 ||
      parsedInstallments > 1825
    ) {
      throw new LedgerError(
        "Installments count must be an integer between 1 and 1825.",
        400
      );
    }

    if (
      product &&
      (principalPaise < product.minAmountPaise ||
        principalPaise > product.maxAmountPaise)
    ) {
      throw new LedgerError(
        `Loan amount must be between ₹${paiseToRupees(product.minAmountPaise)} and ₹${paiseToRupees(product.maxAmountPaise)}`,
        400
      );
    }

    let resolvedGroupMembers = [];
    const cleanGroupName = String(groupName || "").trim().slice(0, 120);

    if (resolvedLoanType === "group") {
      const rawIds = [
        String(customerId),
        ...(Array.isArray(groupMemberIds) ? groupMemberIds.map(String) : []),
      ];
      const uniqueIds = Array.from(new Set(rawIds.filter(Boolean)));

      if (uniqueIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
        throw new LedgerError(
          "One or more selected group member IDs are invalid.",
          400
        );
      }

      if (uniqueIds.length < 3) {
        throw new LedgerError(
          "Group loan requires at least 3 distinct existing CBS members.",
          400
        );
      }

      const memberDocs = await Customer.find({ _id: { $in: uniqueIds } })
        .select("_id customerCode fullName status membershipStatus kycStatus")
        .lean();

      if (memberDocs.length !== uniqueIds.length) {
        throw new LedgerError(
          "One or more selected group members were not found.",
          404
        );
      }

      for (const m of memberDocs) {
        if (m.status !== "active") {
          throw new LedgerError(
            `Group member ${m.fullName} (${m.customerCode}) must be active.`,
            400
          );
        }
        if (m.membershipStatus !== "active") {
          throw new LedgerError(
            `Group member ${m.fullName} (${m.customerCode}) must have active membership.`,
            400
          );
        }
        if (m.kycStatus !== "verified") {
          throw new LedgerError(
            `Group member ${m.fullName} (${m.customerCode}) must have verified KYC.`,
            400
          );
        }
      }

      resolvedGroupMembers = uniqueIds;
    }

    let disbursementAccount = null;
    if (disbursementAccountId) {
      if (!mongoose.Types.ObjectId.isValid(disbursementAccountId)) {
        throw new LedgerError("Invalid disbursement account ID", 400);
      }
      disbursementAccount = await Account.findOne({
        _id: disbursementAccountId,
        customer: customer._id,
        status: "active",
      });
      if (!disbursementAccount) {
        throw new LedgerError(
          "Active customer disbursement account not found",
          404
        );
      }
    }

    let resolvedInterestRate = product?.interestRate;
    if (
      interestRate !== undefined &&
      interestRate !== "" &&
      interestRate !== null
    ) {
      const parsedRate = Number(interestRate);
      if (!Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 48) {
        throw new LedgerError(
          "Interest rate must be between 0% and 48% p.a.",
          400
        );
      }
      resolvedInterestRate = parsedRate;
    }
    if (!Number.isFinite(resolvedInterestRate)) {
      throw new LedgerError("Annual interest rate (% p.a.) is required.", 400);
    }

    const parsedFeePct = Number(
      product ? product.processingFeePercent : processingFeePercent
    );
    if (!Number.isFinite(parsedFeePct) || parsedFeePct < 0 || parsedFeePct > 10) {
      throw new LedgerError(
        "Processing fee percentage must be between 0% and 10%.",
        400
      );
    }

    const parsedPenaltyPct = Number(
      product ? product.latePenaltyRatePerMonth : latePenaltyRatePerMonth
    );
    if (
      !Number.isFinite(parsedPenaltyPct) ||
      parsedPenaltyPct < 0 ||
      parsedPenaltyPct > 24
    ) {
      throw new LedgerError(
        "Late penalty rate must be between 0% and 24% per month.",
        400
      );
    }

    const parsedForeclosurePct = Number(
      product ? product.foreclosureChargePercent : foreclosureChargePercent
    );
    if (
      !Number.isFinite(parsedForeclosurePct) ||
      parsedForeclosurePct < 0 ||
      parsedForeclosurePct > 10
    ) {
      throw new LedgerError(
        "Foreclosure charge must be between 0% and 10%.",
        400
      );
    }

    const emiCalc = calculateReducingBalanceEMI({
      principalPaise,
      annualRatePercent: resolvedInterestRate,
      installmentsCount: parsedInstallments,
      repaymentFrequency: resolvedFrequency,
    });

    const eligibility = assessLoanEligibility({
      customer,
      monthlyIncomePaise,
      existingObligationsPaise,
      proposedEmiPaise: emiCalc.emiPaise,
      repaymentFrequency: resolvedFrequency,
    });

    if (!eligibility.eligible) {
      const err = new LedgerError(eligibility.reasons.join("; "), 400);
      err.extra = { eligibility };
      throw err;
    }

    const processingFeePaise = Math.round(principalPaise * (parsedFeePct / 100));

    const origination = parseOriginationDetails({
      product,
      loanType: resolvedLoanType,
      principalPaise,
      employmentProfile,
      guarantor,
      collateral,
      collateralDetails,
    });

    if (origination.error) {
      throw new LedgerError(origination.error, 400);
    }

    const loanNumber = generateReferenceCode("LN", 3);
    const sanitizedDocs = [];
    const docList = Array.isArray(documents) ? documents.slice(0, 10) : [];

    for (const d of docList) {
      const docType = String(d?.documentType || "").trim().slice(0, 60);
      const rawDocNumber = String(d?.documentNumber || "").trim();
      const docNumber = (
        rawDocNumber ||
        (d?.contentBase64 ? String(d?.fileName || "Attached Document").trim() : "")
      ).slice(0, 80);
      if (!docType || !docNumber) continue;

      const entry = {
        documentType: docType,
        documentNumber: docNumber,
        verified: false,
      };

      if (d?.contentBase64) {
        const saved = await saveEncryptedDocument({
          category: "loan-documents",
          entityCode: loanNumber,
          fileName: d.fileName || `${docType}.pdf`,
          mimeType: d.mimeType,
          contentBase64: d.contentBase64,
        });
        savedStorageKeys.push(saved.storageKey);
        entry.fileName = saved.fileName;
        entry.mimeType = saved.mimeType;
        entry.storageKey = saved.storageKey;
        entry.uploadedBy = user._id;
        entry.uploadedAt = new Date();
      }

      sanitizedDocs.push(entry);
    }

    const derivedTenureMonths = estimateTenureMonths(
      parsedInstallments,
      resolvedFrequency
    );

    const loan = await Loan.create({
      loanNumber,
      customer: customer._id,
      branch: customer.homeBranch || null,
      disbursementAccount: disbursementAccount?._id || null,
      loanProduct: product?._id || null,
      loanType: resolvedLoanType,
      repaymentFrequency: resolvedFrequency,
      installmentsCount: parsedInstallments,
      groupName: resolvedLoanType === "group" ? cleanGroupName : "",
      groupMembers: resolvedGroupMembers,
      principalAmount: paiseToRupees(principalPaise),
      principalPaise,
      interestRate: resolvedInterestRate,
      tenureMonths: derivedTenureMonths,
      processingFeePercent: parsedFeePct,
      foreclosureChargePercent: parsedForeclosurePct,
      processingFeePaise,
      latePenaltyRatePerMonth: parsedPenaltyPct,
      emiAmount: paiseToRupees(emiCalc.emiPaise),
      emiPaise: emiCalc.emiPaise,
      totalInterestPaise: emiCalc.totalInterestPaise,
      totalPayablePaise: emiCalc.totalPayablePaise,
      outstandingPrincipalPaise: principalPaise,
      outstandingPrincipal: paiseToRupees(principalPaise),
      monthlyIncomePaise,
      existingObligationsPaise,
      eligibilitySummary: eligibility,
      employmentProfile: origination.employmentProfile,
      guarantor: origination.guarantor,
      collateral: origination.collateral,
      purpose: purpose?.trim() || "",
      collateralDetails: origination.collateralDetails,
      documents: sanitizedDocs,
      emiSchedule: emiCalc.schedule,
      autoDebitEnabled: Boolean(autoDebitEnabled && disbursementAccount),
      status: "applied",
      appliedBy: user._id,
    });

    return Loan.findById(loan._id).populate(LOAN_POPULATE);
  } catch (error) {
    for (const key of savedStorageKeys) {
      await deleteEncryptedDocument(key).catch(() => {});
    }
    throw error;
  }
};

export const listLoans = async ({ query }) => {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 10));
  const { status, loanType, customerId, search, assetClassification } = query;
  const filter = {};

  if (status) filter.status = status;
  if (loanType) filter.loanType = loanType;
  if (assetClassification) filter.assetClassification = assetClassification;
  if (customerId) {
    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      throw new LedgerError("Invalid customer ID", 400);
    }
    filter.customer = customerId;
  }

  if (search?.trim()) {
    const escaped = search
      .trim()
      .slice(0, 100)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [{ loanNumber: { $regex: escaped, $options: "i" } }];
  }

  const [loans, total, summaryAgg] = await Promise.all([
    Loan.find(filter)
      .populate(LOAN_POPULATE)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Loan.countDocuments(filter),
    Loan.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          applied: { $sum: { $cond: [{ $eq: ["$status", "applied"] }, 1, 0] } },
          approved: { $sum: { $cond: [{ $eq: ["$status", "approved"] }, 1, 0] } },
          disbursed: { $sum: { $cond: [{ $eq: ["$status", "disbursed"] }, 1, 0] } },
          rejected: { $sum: { $cond: [{ $eq: ["$status", "rejected"] }, 1, 0] } },
          closed: { $sum: { $cond: [{ $eq: ["$status", "closed"] }, 1, 0] } },
          outstandingPrincipalPaise: {
            $sum: {
              $cond: [
                { $eq: ["$status", "disbursed"] },
                "$outstandingPrincipalPaise",
                0,
              ],
            },
          },
          overdueLoans: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "disbursed"] },
                    {
                      $gt: [
                        {
                          $size: {
                            $filter: {
                              input: { $ifNull: ["$emiSchedule", []] },
                              as: "inst",
                              cond: { $eq: ["$$inst.status", "overdue"] },
                            },
                          },
                        },
                        0,
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
          smaLoans: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "disbursed"] },
                    { $in: ["$assetClassification", ["sma_0", "sma_1", "sma_2"]] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          npaLoans: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "disbursed"] },
                    { $eq: ["$assetClassification", "npa"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);

  const rawSummary = summaryAgg[0] || {};
  const summary = {
    total: rawSummary.total ?? 0,
    applied: rawSummary.applied ?? 0,
    approved: rawSummary.approved ?? 0,
    disbursed: rawSummary.disbursed ?? 0,
    rejected: rawSummary.rejected ?? 0,
    closed: rawSummary.closed ?? 0,
    outstandingPrincipal: (rawSummary.outstandingPrincipalPaise ?? 0) / 100,
    overdueLoans: rawSummary.overdueLoans ?? 0,
    smaLoans: rawSummary.smaLoans ?? 0,
    npaLoans: rawSummary.npaLoans ?? 0,
  };

  return {
    data: loans,
    summary,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const fetchLoanById = async (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  const loan = await Loan.findById(id).populate(LOAN_POPULATE);
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }
  return loan;
};

export const verifyLoanDoc = async ({ id, index, docId }) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  const loan = await Loan.findById(id);
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }

  let doc = null;
  if (docId && mongoose.Types.ObjectId.isValid(docId)) {
    doc = loan.documents.id(docId);
  } else {
    const idx = Number.parseInt(index, 10);
    if (Number.isInteger(idx) && loan.documents[idx]) {
      doc = loan.documents[idx];
    }
  }

  if (!doc) {
    throw new LedgerError("Document not found", 400);
  }
  doc.verified = true;
  refreshLoanDpdState(loan, new Date(), true);

  await loan.save();
  return Loan.findById(id).populate(LOAN_POPULATE);
};

export const uploadLoanDoc = async ({ id, body, userId }) => {
  const { documentType, documentNumber, fileName, mimeType, contentBase64 } =
    body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  if (!documentType?.trim() || !documentNumber?.trim() || !contentBase64) {
    throw new LedgerError(
      "documentType, documentNumber, and file contentBase64 are required",
      400
    );
  }

  const loan = await Loan.findById(id);
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }

  const saved = await saveEncryptedDocument({
    category: "loan-documents",
    entityCode: loan.loanNumber,
    fileName: fileName || `${documentType.trim()}.pdf`,
    mimeType,
    contentBase64,
  });

  loan.documents.push({
    documentType: documentType.trim().slice(0, 60),
    documentNumber: documentNumber.trim().slice(0, 80),
    fileName: saved.fileName,
    mimeType: saved.mimeType,
    storageKey: saved.storageKey,
    uploadedBy: userId,
    uploadedAt: new Date(),
    verified: false,
  });

  refreshLoanDpdState(loan, new Date(), true);

  await loan.save();
  return Loan.findById(id).populate(LOAN_POPULATE);
};

export const fetchLoanDocFile = async ({ id, docId }) => {
  if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(docId)) {
    throw new LedgerError("Invalid loan or document ID", 400);
  }

  const loan = await Loan.findById(id).select("+documents.storageKey");
  if (!loan) {
    throw new LedgerError("Loan not found", 404);
  }

  const doc = loan.documents.id(docId);
  if (!doc || !doc.storageKey) {
    throw new LedgerError("Stored document file not found", 404);
  }

  const fileBuf = await readEncryptedDocument(doc.storageKey);
  return { loan, doc, fileBuf };
};

export const decideLoanApplication = async ({
  id,
  decision,
  rejectionReason,
  user,
}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }
  if (
    decision === "rejected" &&
    (typeof rejectionReason !== "string" || !rejectionReason.trim())
  ) {
    throw new LedgerError("Rejection reason is required", 400);
  }

  const isSuperAdmin = user.role === "super_admin";
  const now = new Date();
  const updateFields =
    decision === "approved"
      ? {
          status: "approved",
          approvedBy: user._id,
          approvedAt: now,
        }
      : {
          status: "rejected",
          rejectedBy: user._id,
          rejectedAt: now,
          rejectionReason: rejectionReason.trim().slice(0, 500),
        };

  const loan = await Loan.findOneAndUpdate(
    {
      _id: id,
      status: "applied",
      ...(!isSuperAdmin ? { appliedBy: { $ne: user._id } } : {}),
    },
    { $set: updateFields },
    { new: true }
  ).populate(LOAN_POPULATE);

  if (!loan) {
    const existing = await Loan.findById(id);
    if (!existing) {
      throw new LedgerError("Loan not found", 404);
    }
    if (!isSuperAdmin && existing.appliedBy.toString() === user._id.toString()) {
      throw new LedgerError(
        decision === "approved"
          ? "You cannot approve your own loan application"
          : "You cannot reject your own loan application",
        403
      );
    }
    throw new LedgerError("Loan is not in applied status", 409);
  }

  notifyLoanEvent({
    loanId: loan._id,
    event: decision === "approved" ? "loan_approved" : "loan_rejected",
  });

  return loan;
};

export const disburseApprovedLoan = async ({ id, disbursementAccountId, userId }) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new LedgerError("Invalid loan ID", 400);
  }

  const session = await mongoose.startSession();
  try {
    let disbursedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const loan = await Loan.findOne({
        _id: id,
        status: "approved",
        disbursementTransaction: null,
      }).session(session);

      if (!loan) {
        const existing = await Loan.findById(id).session(session);
        if (!existing) throw new LedgerError("Loan not found", 404);
        if (existing.status === "disbursed" || existing.disbursementTransaction) {
          throw new LedgerError("Loan has already been disbursed", 409);
        }
        throw new LedgerError("Only approved loans can be disbursed", 409);
      }

      const targetAccountId = disbursementAccountId || loan.disbursementAccount;
      let targetAccount = null;

      if (targetAccountId) {
        if (!mongoose.Types.ObjectId.isValid(targetAccountId)) {
          throw new LedgerError("Invalid disbursement account ID", 400);
        }
        targetAccount = await Account.findOne({
          _id: targetAccountId,
          customer: loan.customer,
          status: "active",
        }).session(session);

        if (!targetAccount) {
          throw new LedgerError(
            "Active customer disbursement account not found",
            404
          );
        }
      }

      const freshSchedule = calculateReducingBalanceEMI({
        principalPaise: loan.principalPaise,
        annualRatePercent: loan.interestRate,
        installmentsCount: loan.installmentsCount || loan.tenureMonths,
        repaymentFrequency: loan.repaymentFrequency || "monthly",
        startDate: now,
      });

      const txRef = generateTransactionReference();
      let disbursementTxId = null;

      if (targetAccount) {
        const [tx] = await Transaction.create(
          [
            {
              referenceNumber: txRef,
              transactionType: "deposit",
              fromAccount: null,
              toAccount: targetAccount._id,
              amount: loan.principalAmount,
              amountPaise: loan.principalPaise,
              currency: "INR",
              description: `Loan disbursement (${loan.loanNumber})`,
              status: "approved",
              initiatedBy: userId,
              approvedBy: userId,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await LedgerEntry.create(
          [
            {
              transaction: tx._id,
              account: targetAccount._id,
              entryType: "credit",
              amountPaise: loan.principalPaise,
              currency: "INR",
              postedBy: userId,
              postedAt: now,
            },
          ],
          { session }
        );

        disbursementTxId = tx._id;
        scheduleTransactionAlertEmails(tx._id, session);
      }

      const creditCode = targetAccount ? "2001" : "1001";
      const glMap = await loadSystemGLByCodes(
        ["1003", creditCode, "1001", "4003"],
        session
      );

      if (glMap) {
        await postJournalEntry({
          narration: `Loan disbursement (${loan.loanNumber})`,
          lines: [
            {
              glAccount: glMap.get("1003"),
              entryType: "debit",
              amountPaise: loan.principalPaise,
              description: `Principal receivable for ${loan.loanNumber}`,
            },
            {
              glAccount: glMap.get(creditCode),
              entryType: "credit",
              amountPaise: loan.principalPaise,
              description: targetAccount
                ? `Credited to ${targetAccount.accountNumber}`
                : `Cash disbursement for ${loan.loanNumber}`,
            },
          ],
          postedBy: userId,
          sourceModule: "transaction",
          referenceId: disbursementTxId || loan._id,
          referenceNumber: txRef,
          session,
        });

        if (loan.processingFeePaise > 0) {
          await postJournalEntry({
            narration: `Loan processing fee (${loan.loanNumber})`,
            lines: [
              {
                glAccount: glMap.get("1001"),
                entryType: "debit",
                amountPaise: loan.processingFeePaise,
                description: `Processing fee collected for ${loan.loanNumber}`,
              },
              {
                glAccount: glMap.get("4003"),
                entryType: "credit",
                amountPaise: loan.processingFeePaise,
                description: `Processing fee income (${loan.loanNumber})`,
              },
            ],
            postedBy: userId,
            sourceModule: "transaction",
            referenceId: loan._id,
            referenceNumber: loan.loanNumber,
            session,
          });
        }
      }

      loan.disbursementAccount = targetAccount?._id || null;
      loan.emiSchedule = freshSchedule.schedule;
      loan.status = "disbursed";
      loan.disbursedBy = userId;
      loan.disbursedAt = now;
      loan.disbursementTransaction = disbursementTxId || loan._id;
      await loan.save({ session });

      disbursedId = loan._id;
    });

    notifyLoanEvent({ loanId: disbursedId, event: "loan_disbursed" });
    return Loan.findById(disbursedId).populate(LOAN_POPULATE);
  } finally {
    await session.endSession();
  }
};
