import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import Beneficiary from "../models/Beneficiary.js";
import Customer from "../models/Customer.js";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import { postExternalTransferSettlementGLJournal } from "../services/gl.service.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  canBypassBranchScope,
  computePayloadHash,
  getBranchScopedAccountIds,
  getEffectiveSystemLimits,
} from "../services/branchScope.service.js";
import {
  assertAccountAllowsOperation,
  assertSufficientWithdrawableBalance,
  LedgerError,
  postTransactionToLedger,
} from "../services/ledger.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import {
  generateTransferReceiptNumber,
  generateTransferReference,
} from "../utils/generateTransferReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const ALLOWED_RAILS = ["internal", "neft", "rtgs", "imps", "upi"];

const formatRupeesLabel = (paise) =>
  `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

const TRANSFER_POPULATE = [
  {
    path: "fromAccount",
    select: "accountNumber accountType status currency customer branch savingsProduct",
    populate: [
      { path: "customer", select: "customerCode fullName" },
      { path: "branch", select: "branchCode branchName ifscCode" },
      { path: "savingsProduct", select: "productCode productName" },
    ],
  },
  {
    path: "toAccount",
    select: "accountNumber accountType status currency customer branch savingsProduct",
    populate: [
      { path: "customer", select: "customerCode fullName" },
      { path: "branch", select: "branchCode branchName ifscCode" },
      { path: "savingsProduct", select: "productCode productName" },
    ],
  },
  {
    path: "beneficiary",
    select: "beneficiaryName nickname transferChannel accountNumber ifscCode bankName upiId",
  },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "cancelledBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  { path: "settledBy", select: "name employeeId" },
  { path: "returnedBy", select: "name employeeId" },
  { path: "transaction", select: "referenceNumber status ledgerPosted channel utrNumber valueDate" },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

const populateTransferById = (id) =>
  Transfer.findById(id).populate(TRANSFER_POPULATE);

const checkTransferLimits = async ({
  fromAccountId,
  amountPaise,
  excludeTransferId = null,
  session = null,
}) => {
  const sysLimits = await getEffectiveSystemLimits(session);
  const singleLimit = sysLimits.maxSingleTransferPaise;
  if (singleLimit > 0 && amountPaise > singleLimit) {
    throw new LedgerError(
      `Single transfer cannot exceed ${formatRupeesLabel(singleLimit)}`,
      400
    );
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const match = {
    fromAccount: new mongoose.Types.ObjectId(fromAccountId),
    status: { $in: ["pending", "approved"] },
    createdAt: { $gte: startOfDay },
  };

  if (excludeTransferId) {
    match._id = { $ne: new mongoose.Types.ObjectId(excludeTransferId) };
  }

  const agg = Transfer.aggregate([
    { $match: match },
    { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    agg.session(session);
  }

  const accQuery = Account.findById(fromAccountId)
    .populate("savingsProduct", "productName dailyTransferLimitPaise")
    .lean();
  if (session) accQuery.session(session);

  const [todayRows, sourceAcc] = await Promise.all([agg, accQuery]);
  const usedTodayPaise = todayRows[0]?.totalPaise || 0;
  const schemeDailyLimit = sourceAcc?.savingsProduct?.dailyTransferLimitPaise;
  const dailyLimit = Number.isInteger(schemeDailyLimit)
    ? schemeDailyLimit
    : sysLimits.dailyTransferLimitPaise;

  if (dailyLimit === 0) {
    throw new LedgerError(
      `Transfers are disabled for the ${sourceAcc?.savingsProduct?.productName || "selected"} scheme`,
      400
    );
  }

  if (usedTodayPaise + amountPaise > dailyLimit) {
    throw new LedgerError(
      `Daily transfer limit of ${formatRupeesLabel(dailyLimit)} exceeded`,
      400
    );
  }
};

// CREATE TRANSFER REQUEST
export const createTransfer = async (req, res) => {
  try {
    const {
      fromAccountId,
      toAccountId,
      beneficiaryId,
      paymentRail = "internal",
      transferScope,
      amount,
      remarks,
      externalRecipient,
    } = req.body;

    const payloadHash = computePayloadHash({
      fromAccountId: String(fromAccountId || ""),
      toAccountId: String(toAccountId || ""),
      beneficiaryId: String(beneficiaryId || ""),
      paymentRail: String(paymentRail || "internal"),
      amount: Number(amount) || 0,
    });

    const rawIdempotencyKey =
      req.get("Idempotency-Key") ?? req.body.idempotencyKey;
    let idempotencyKey;

    if (
      rawIdempotencyKey !== undefined &&
      rawIdempotencyKey !== null &&
      String(rawIdempotencyKey).trim() !== ""
    ) {
      idempotencyKey = String(rawIdempotencyKey).trim();
      if (idempotencyKey.length > 128) {
        return res.status(400).json({
          success: false,
          message: "Idempotency key cannot exceed 128 characters",
        });
      }

      const existing = await Transfer.findOne({ idempotencyKey }).populate(
        TRANSFER_POPULATE
      );
      if (existing) {
        if (
          existing.initiatedBy?._id?.toString() !== req.user._id.toString()
        ) {
          return res.status(409).json({
            success: false,
            message: "Idempotency key is already in use",
          });
        }
        if (existing.idempotencyHash && existing.idempotencyHash !== payloadHash) {
          return res.status(409).json({
            success: false,
            message: "Idempotency key cannot be reused with different transfer details",
          });
        }

        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Transfer request already exists",
          data: existing,
        });
      }
    }

    if (!fromAccountId || !mongoose.Types.ObjectId.isValid(fromAccountId)) {
      return res.status(400).json({
        success: false,
        message: "Valid source account ID is required",
      });
    }

    if (!ALLOWED_RAILS.includes(paymentRail)) {
      return res.status(400).json({
        success: false,
        message: "Payment rail must be internal, neft, rtgs, imps, or upi",
      });
    }

    let amountPaise;
    try {
      amountPaise = rupeesToPaise(amount);
    } catch (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError.message,
      });
    }

    if (paymentRail === "rtgs" && amountPaise < 20000000) {
      return res.status(400).json({
        success: false,
        message: "RTGS transfers require a minimum amount of ₹2,00,000.00.",
      });
    }
    if (paymentRail === "imps" && amountPaise > 50000000) {
      return res.status(400).json({
        success: false,
        message: "IMPS transfers cannot exceed ₹5,00,000.00 per transaction.",
      });
    }
    if (paymentRail === "upi" && amountPaise > 10000000) {
      return res.status(400).json({
        success: false,
        message: "UPI transfers cannot exceed ₹1,00,000.00 per transaction.",
      });
    }

    const sourceAccount = await Account.findById(fromAccountId).populate(
      "customer",
      "homeBranch"
    );
    if (!sourceAccount) {
      return res.status(404).json({
        success: false,
        message: "Source account not found",
      });
    }
    await assertAccountInUserBranch(req.user, sourceAccount);
    assertAccountAllowsOperation(sourceAccount, "debit");

    let resolvedBeneficiary = null;
    if (beneficiaryId) {
      if (!mongoose.Types.ObjectId.isValid(beneficiaryId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid beneficiary ID",
        });
      }

      resolvedBeneficiary = await Beneficiary.findOne({
        _id: beneficiaryId,
        status: "active",
      });

      if (!resolvedBeneficiary) {
        return res.status(404).json({
          success: false,
          message: "Active beneficiary not found",
        });
      }

      const sourceCustomerId =
        sourceAccount.customer?._id?.toString() ||
        sourceAccount.customer?.toString();
      if (
        sourceCustomerId &&
        resolvedBeneficiary.customer?.toString() !== sourceCustomerId
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Selected beneficiary does not belong to the source account holder.",
        });
      }

      if (resolvedBeneficiary.transferChannel !== paymentRail) {
        return res.status(400).json({
          success: false,
          message: "Selected beneficiary channel does not match payment rail",
        });
      }
    }

    let resolvedToAccount = null;
    let resolvedScope = transferScope;
    let simulationNote = "";
    let recipientSnapshot = {};

    if (paymentRail === "internal") {
      const targetId = toAccountId || resolvedBeneficiary?.internalAccount;
      if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
        return res.status(400).json({
          success: false,
          message: "Valid destination account is required for internal transfers",
        });
      }

      if (targetId.toString() === sourceAccount._id.toString()) {
        return res.status(400).json({
          success: false,
          message: "Source and destination accounts cannot be the same",
        });
      }

      const destAccount = await Account.findById(targetId).populate(
        "customer",
        "homeBranch"
      );
      if (!destAccount) {
        return res.status(404).json({
          success: false,
          message: "Destination account not found",
        });
      }
      assertAccountAllowsOperation(destAccount, "credit");

      resolvedToAccount = destAccount._id;

      const srcBranchId =
        sourceAccount.branch?.toString() ||
        sourceAccount.customer?.homeBranch?.toString() ||
        "";
      const dstBranchId =
        destAccount.branch?.toString() ||
        destAccount.customer?.homeBranch?.toString() ||
        "";

      if (srcBranchId && dstBranchId) {
        resolvedScope =
          srcBranchId === dstBranchId ? "same_branch" : "inter_branch";
      } else {
        resolvedScope =
          transferScope === "inter_branch" ? "inter_branch" : "same_branch";
      }
    } else {
      resolvedScope = "external_simulated";
      simulationNote = `Outward ${paymentRail.toUpperCase()} clearing: routed via GL 2004 (Outward Clearing Payable) until settled with Nostro/RBI switch (GL 1002).`;

      const rawRecipient = resolvedBeneficiary
        ? {
            name: resolvedBeneficiary.beneficiaryName,
            accountNumber: resolvedBeneficiary.accountNumber,
            ifscCode: resolvedBeneficiary.ifscCode,
            bankName: resolvedBeneficiary.bankName,
            upiId: resolvedBeneficiary.upiId,
          }
        : externalRecipient || {};

      if (!rawRecipient.name?.trim()) {
        return res.status(400).json({
          success: false,
          message: "Recipient name is required for external payment rails",
        });
      }

      if (paymentRail === "upi") {
        const upiVal = rawRecipient.upiId?.trim() || "";
        if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(upiVal)) {
          return res.status(400).json({
            success: false,
            message: "Valid recipient UPI ID (e.g. name@bank) is required",
          });
        }
      } else {
        const ifscVal = rawRecipient.ifscCode?.trim().toUpperCase() || "";
        if (
          !rawRecipient.accountNumber?.trim() ||
          !ifscVal ||
          !rawRecipient.bankName?.trim()
        ) {
          return res.status(400).json({
            success: false,
            message:
              "Recipient account number, IFSC code, and bank name are required",
          });
        }
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscVal)) {
          return res.status(400).json({
            success: false,
            message:
              "Valid 11-character IFSC code (e.g. SBIN0001234) is required",
          });
        }
      }

      recipientSnapshot = {
        name: rawRecipient.name.trim(),
        accountNumber: rawRecipient.accountNumber?.trim() || "",
        ifscCode: rawRecipient.ifscCode?.trim().toUpperCase() || "",
        bankName: rawRecipient.bankName?.trim() || "",
        upiId: rawRecipient.upiId?.trim().toLowerCase() || "",
      };
    }

    const session = await mongoose.startSession();
    let createdTransferId = null;

    try {
      await session.withTransaction(async () => {
        await Account.updateOne(
          { _id: sourceAccount._id },
          { $inc: { balanceLockVersion: 1 } },
          { session }
        );

        const lockedSource = await Account.findById(sourceAccount._id).session(
          session
        );
        assertAccountAllowsOperation(lockedSource, "debit");

        await assertSufficientWithdrawableBalance({
          account: lockedSource,
          amountPaise,
          session,
        });

        await checkTransferLimits({
          fromAccountId: lockedSource._id,
          amountPaise,
          session,
        });

        const [created] = await Transfer.create(
          [
            {
              transferReference: generateTransferReference(),
              transferScope: resolvedScope,
              paymentRail,
              simulationNote,
              fromAccount: lockedSource._id,
              toAccount: resolvedToAccount,
              beneficiary: resolvedBeneficiary?._id || null,
              externalRecipient: recipientSnapshot,
              amount: paiseToRupees(amountPaise),
              amountPaise,
              remarks: remarks?.trim() || "",
              status: "pending",
              initiatedBy: req.user._id,
              ...(idempotencyKey
                ? { idempotencyKey, idempotencyHash: payloadHash }
                : {}),
            },
          ],
          { session }
        );
        createdTransferId = created._id;
      });
    } finally {
      await session.endSession();
    }

    const populated = await populateTransferById(createdTransferId);

    return res.status(201).json({
      success: true,
      message: "Transfer request created successfully",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey) {
      const idempotencyKey = String(
        req.get("Idempotency-Key") ?? req.body.idempotencyKey
      ).trim();
      const existing = await Transfer.findOne({ idempotencyKey }).populate(
        TRANSFER_POPULATE
      );

      if (
        existing &&
        existing.initiatedBy?._id?.toString() === req.user._id.toString()
      ) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Transfer request already exists",
          data: existing,
        });
      }

      return res.status(409).json({
        success: false,
        message: "Idempotency key is already in use",
      });
    }

    console.error("Create transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create transfer request",
    });
  }
};

// GET ALL TRANSFERS
export const getTransfers = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );

    const {
      status,
      paymentRail,
      transferScope,
      settlementStatus,
      reversalStatus,
      accountId,
      fromDate,
      toDate,
      search,
    } = req.query;
    const conditions = [];

    const branchFilter = await buildAccountBranchFilter(req.user, [
      "fromAccount",
      "toAccount",
    ]);
    if (Object.keys(branchFilter).length > 0) {
      conditions.push(branchFilter);
    }

    if (status) conditions.push({ status });
    if (paymentRail) conditions.push({ paymentRail });
    if (transferScope) conditions.push({ transferScope });
    if (settlementStatus) conditions.push({ settlementStatus });
    if (reversalStatus) conditions.push({ reversalStatus });

    if (fromDate || toDate) {
      const range = {};
      if (fromDate) {
        const s = new Date(fromDate);
        if (!Number.isNaN(s.getTime())) range.$gte = s;
      }
      if (toDate) {
        const e = new Date(toDate);
        if (!Number.isNaN(e.getTime())) {
          e.setHours(23, 59, 59, 999);
          range.$lte = e;
        }
      }
      if (Object.keys(range).length > 0) {
        conditions.push({ createdAt: range });
      }
    }

    if (accountId) {
      if (!mongoose.Types.ObjectId.isValid(accountId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid account ID",
        });
      }
      conditions.push({ $or: [{ fromAccount: accountId }, { toAccount: accountId }] });
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = { $regex: escaped, $options: "i" };

      const matchedCustomers = await Customer.find({
        $or: [{ fullName: regex }, { customerCode: regex }],
      })
        .select("_id")
        .limit(30)
        .lean();

      const accQuery = matchedCustomers.length
        ? {
            $or: [
              { accountNumber: regex },
              { customer: { $in: matchedCustomers.map((c) => c._id) } },
            ],
          }
        : { accountNumber: regex };

      const matchedAccounts = await Account.find(accQuery)
        .select("_id")
        .limit(40)
        .lean();
      const matchedAccIds = matchedAccounts.map((a) => a._id);

      const orClauses = [
        { transferReference: regex },
        { receiptNumber: regex },
        { utrNumber: regex },
        { "externalRecipient.name": regex },
        { "externalRecipient.upiId": regex },
        { "externalRecipient.accountNumber": regex },
      ];
      if (matchedAccIds.length > 0) {
        orClauses.push(
          { fromAccount: { $in: matchedAccIds } },
          { toAccount: { $in: matchedAccIds } }
        );
      }

      conditions.push({ $or: orClauses });
    }

    const filter = conditions.length > 0 ? { $and: conditions } : {};
    const branchOnlyFilter =
      Object.keys(branchFilter).length > 0 ? branchFilter : {};
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [transfers, total, summaryAgg] = await Promise.all([
      Transfer.find(filter)
        .populate(TRANSFER_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),

      Transfer.countDocuments(filter),

      Transfer.aggregate([
        { $match: branchOnlyFilter },
        {
          $group: {
            _id: null,
            pendingCount: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
            },
            queuedSettlementCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $ne: ["$paymentRail", "internal"] },
                      { $eq: ["$settlementStatus", "queued"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            queuedSettlementPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $ne: ["$paymentRail", "internal"] },
                      { $eq: ["$settlementStatus", "queued"] },
                    ],
                  },
                  "$amountPaise",
                  0,
                ],
              },
            },
            reversalPendingCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$reversalStatus", "pending"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            approvedTodayVolumePaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $gte: ["$approvedAt", startOfToday] },
                    ],
                  },
                  "$amountPaise",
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
      pendingCount: rawSummary.pendingCount || 0,
      queuedSettlementCount: rawSummary.queuedSettlementCount || 0,
      queuedSettlementAmount: (rawSummary.queuedSettlementPaise || 0) / 100,
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayVolume: (rawSummary.approvedTodayVolumePaise || 0) / 100,
    };

    return res.status(200).json({
      success: true,
      data: transfers,
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("Get transfers error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transfers",
    });
  }
};

// GET TRANSFER BY ID
export const getTransferById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID",
      });
    }

    const transfer = await populateTransferById(id);

    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: "Transfer not found",
      });
    }

    if (!canBypassBranchScope(req.user)) {
      const allowedIds = await getBranchScopedAccountIds(req.user);
      if (allowedIds !== null) {
        const allowedSet = new Set(allowedIds.map((aid) => String(aid)));
        const fromMatch =
          transfer.fromAccount &&
          allowedSet.has(String(transfer.fromAccount._id || transfer.fromAccount));
        const toMatch =
          transfer.toAccount &&
          allowedSet.has(String(transfer.toAccount._id || transfer.toAccount));
        if (!fromMatch && !toMatch) {
          return res.status(403).json({
            success: false,
            message: "Access denied: transfer belongs to a different branch.",
          });
        }
      }
    }

    return res.status(200).json({
      success: true,
      data: transfer,
    });
  } catch (error) {
    console.error("Get transfer details error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch transfer details",
    });
  }
};

// APPROVE TRANSFER (ATOMIC POSTING + FAILURE RECORDING ON ROLLBACK)
export const approveTransfer = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid transfer ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.fromAccount, session);
      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const isInternalPre = preCheck.paymentRail === "internal";
      const utrNumber = isInternalPre
        ? ""
        : `UTR${Date.now()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          status: "pending",
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: req.user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            settlementStatus: isInternalPre ? "not_applicable" : "queued",
            utrNumber,
            approvedBy: req.user._id,
            approvedAt: now,
            receiptNumber: generateTransferReceiptNumber(),
            transaction: txId,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!transfer) {
        const existing = await Transfer.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Transfer not found", 404);
        }

        if (
          req.user.role !== "super_admin" &&
          existing.initiatedBy.toString() === req.user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own transfer", 403);
        }

        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Transfer has already been posted to the ledger",
            409
          );
        }

        throw new LedgerError("Transfer is no longer pending", 409);
      }

      await checkTransferLimits({
        fromAccountId: transfer.fromAccount,
        amountPaise: transfer.amountPaise,
        excludeTransferId: transfer._id,
        session,
      });

      const isInternal = transfer.paymentRail === "internal";
      const externalPartyName =
        transfer.externalRecipient?.name ||
        transfer.externalRecipient?.upiId ||
        transfer.externalRecipient?.accountNumber ||
        "External Payee";

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: isInternal ? "transfer" : "withdrawal",
            category: "transfer",
            channel: isInternal ? "internal" : transfer.paymentRail,
            settlementGlCode: isInternal ? "" : "2004",
            counterpartyLabel: isInternal
              ? ""
              : `Outward ${transfer.paymentRail.toUpperCase()} — ${externalPartyName} (GL 2004)`.slice(0, 180),
            utrNumber: transfer.utrNumber || "",
            valueDate: now,
            fromAccount: transfer.fromAccount,
            toAccount: isInternal ? transfer.toAccount : null,
            amount: transfer.amount,
            amountPaise: transfer.amountPaise,
            currency: transfer.currency,
            description:
              transfer.remarks ||
              `${transfer.paymentRail.toUpperCase()} transfer (${transfer.transferReference})`,
            status: "approved",
            initiatedBy: transfer.initiatedBy,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction,
        postedBy: req.user._id,
        session,
      });

      approvedId = transfer._id;
    });

    const populated = await populateTransferById(approvedId);

    return res.status(200).json({
      success: true,
      message: "Transfer approved and posted to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      // If atomic ledger posting failed due to balance/account rule (statusCode 400),
      // mark the transfer as failed while leaving zero ledger or transaction records.
      if (error.statusCode === 400) {
        const failedTransfer = await Transfer.findOneAndUpdate(
          { _id: id, status: "pending", ledgerPosted: { $ne: true } },
          { $set: { status: "failed", failureReason: error.message } },
          { new: true }
        ).populate(TRANSFER_POPULATE);

        return res.status(400).json({
          success: false,
          message: error.message,
          data: failedTransfer || undefined,
        });
      }

      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve transfer",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT TRANSFER
export const rejectTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID",
      });
    }

    if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
      });
    }

    if (rejectionReason.trim().length > 500) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason cannot exceed 500 characters",
      });
    }

    const isSuperAdmin = req.user.role === "super_admin";
    const preCheck = await Transfer.findById(id).select("fromAccount").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Transfer not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.fromAccount);
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const transfer = await Transfer.findOneAndUpdate(
      {
        _id: id,
        status: "pending",
        ...(enforceMakerChecker ? { initiatedBy: { $ne: req.user._id } } : {}),
      },
      {
        $set: {
          status: "rejected",
          rejectedBy: req.user._id,
          rejectedAt: new Date(),
          rejectionReason: rejectionReason.trim(),
        },
      },
      {
        new: true,
        runValidators: true,
      }
    ).populate(TRANSFER_POPULATE);

    if (!transfer) {
      const existing = await Transfer.findById(id);

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Transfer not found",
        });
      }

      if (
        !isSuperAdmin &&
        existing.initiatedBy.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot reject your own transfer",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Transfer is no longer pending",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Transfer rejected successfully",
      data: transfer,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to reject transfer",
    });
  }
};

// CANCEL PENDING TRANSFER (BY MAKER)
export const cancelTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { cancellationReason = "Cancelled by initiator" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID",
      });
    }

    if (typeof cancellationReason !== "string" || !cancellationReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Cancellation reason is required",
      });
    }

    const transfer = await Transfer.findOneAndUpdate(
      {
        _id: id,
        status: "pending",
        initiatedBy: req.user._id,
      },
      {
        $set: {
          status: "cancelled",
          cancelledBy: req.user._id,
          cancelledAt: new Date(),
          cancellationReason: cancellationReason.trim(),
        },
      },
      {
        new: true,
        runValidators: true,
      }
    ).populate(TRANSFER_POPULATE);

    if (!transfer) {
      const existing = await Transfer.findById(id);

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Transfer not found",
        });
      }

      if (existing.initiatedBy.toString() !== req.user._id.toString()) {
        return res.status(403).json({
          success: false,
          message: "Only the initiating user can cancel this pending transfer",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Transfer is no longer pending",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Transfer cancelled successfully",
      data: transfer,
    });
  } catch (error) {
    console.error("Cancel transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to cancel transfer",
    });
  }
};

// REQUEST TRANSFER REVERSAL (MAKER-CHECKER STEP 1)
export const reverseTransfer = async (req, res) => {
  try {
    const { id } = req.params;
    const { reversalReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID",
      });
    }

    if (typeof reversalReason !== "string" || !reversalReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Reversal reason is required",
      });
    }

    if (reversalReason.trim().length > 500) {
      return res.status(400).json({
        success: false,
        message: "Reversal reason cannot exceed 500 characters",
      });
    }

    const preCheck = await Transfer.findById(id).select("fromAccount").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Transfer not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.fromAccount);

    const transfer = await Transfer.findOneAndUpdate(
      {
        _id: id,
        status: "approved",
        ledgerPosted: true,
        reversalTransaction: null,
        reversalStatus: { $in: ["none", "rejected", null] },
      },
      {
        $set: {
          reversalStatus: "pending",
          reversalRequestedBy: req.user._id,
          reversalRequestedAt: new Date(),
          reversalReason: reversalReason.trim(),
          reversalRejectionReason: "",
        },
      },
      { new: true, runValidators: true }
    ).populate(TRANSFER_POPULATE);

    if (!transfer) {
      const existing = await Transfer.findById(id);
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Transfer not found",
        });
      }
      if (existing.reversalStatus === "pending") {
        return res.status(409).json({
          success: false,
          message: "A reversal request is already pending checker approval",
        });
      }
      if (existing.status === "reversed" || existing.reversalTransaction) {
        return res.status(409).json({
          success: false,
          message: "Transfer has already been reversed",
        });
      }
      return res.status(409).json({
        success: false,
        message: "Only approved transfers can be requested for reversal",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Reversal request submitted for checker approval",
      data: transfer,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Request transfer reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to submit transfer reversal request",
    });
  }
};

// APPROVE TRANSFER REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-POSTING)
export const approveTransferReversal = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid transfer ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.fromAccount, session);

      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const isInternalPre = preCheck.paymentRail === "internal";
      const wasSettled = preCheck.settlementStatus === "settled";

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          status: "approved",
          ledgerPosted: true,
          reversalStatus: "pending",
          reversalTransaction: null,
          ...(enforceMakerChecker
            ? { reversalRequestedBy: { $ne: req.user._id } }
            : {}),
        },
        {
          $set: {
            status: "reversed",
            reversalStatus: "approved",
            ...(!isInternalPre ? { settlementStatus: "returned" } : {}),
            reversedBy: req.user._id,
            reversedAt: now,
            reversalTransaction: reversalTxId,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!transfer) {
        const existing = await Transfer.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Transfer not found", 404);
        }

        if (
          enforceMakerChecker &&
          existing.reversalRequestedBy?.toString() === req.user._id.toString()
        ) {
          throw new LedgerError(
            "You cannot approve a reversal request you initiated",
            403
          );
        }

        if (existing.status === "reversed" || existing.reversalTransaction) {
          throw new LedgerError("Transfer has already been reversed", 409);
        }

        throw new LedgerError(
          "No pending reversal request found for this transfer",
          409
        );
      }

      const isInternal = transfer.paymentRail === "internal";
      const glCode = isInternal ? "" : wasSettled ? "1002" : "2004";

      const [reversalTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: isInternal ? "transfer" : "deposit",
            category: "reversal",
            channel: isInternal ? "internal" : transfer.paymentRail,
            settlementGlCode: glCode,
            counterpartyLabel: isInternal
              ? ""
              : `${transfer.paymentRail.toUpperCase()} Reversal (GL ${glCode})`,
            utrNumber: transfer.utrNumber || "",
            valueDate: now,
            fromAccount: isInternal ? transfer.toAccount : null,
            toAccount: transfer.fromAccount,
            amount: transfer.amount,
            amountPaise: transfer.amountPaise,
            currency: transfer.currency,
            description: `Reversal/refund of transfer ${transfer.transferReference}: ${transfer.reversalReason}`,
            status: "approved",
            initiatedBy: transfer.reversalRequestedBy || req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: reversalTx,
        postedBy: req.user._id,
        session,
      });

      if (transfer.transaction) {
        await Transaction.findByIdAndUpdate(
          transfer.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      reversedId = transfer._id;
    });

    const populated = await populateTransferById(reversedId);

    return res.status(200).json({
      success: true,
      message: "Transfer reversal approved and refunded to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve transfer reversal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve transfer reversal",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT TRANSFER REVERSAL REQUEST
export const rejectTransferReversal = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID",
      });
    }

    if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
      });
    }

    const preCheck = await Transfer.findById(id).select("fromAccount").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Transfer not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.fromAccount);

    const isSuperAdmin = req.user.role === "super_admin";
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const transfer = await Transfer.findOneAndUpdate(
      {
        _id: id,
        status: "approved",
        reversalStatus: "pending",
        ...(enforceMakerChecker
          ? { reversalRequestedBy: { $ne: req.user._id } }
          : {}),
      },
      {
        $set: {
          reversalStatus: "rejected",
          reversalRejectionReason: rejectionReason.trim().slice(0, 500),
        },
      },
      { new: true, runValidators: true }
    ).populate(TRANSFER_POPULATE);

    if (!transfer) {
      const existing = await Transfer.findById(id);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Transfer not found" });
      }
      if (
        enforceMakerChecker &&
        existing.reversalRequestedBy?.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot reject a reversal request you initiated",
        });
      }
      return res.status(409).json({
        success: false,
        message: "No pending reversal request found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Transfer reversal request rejected",
      data: transfer,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject transfer reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject transfer reversal",
    });
  }
};

// SETTLE EXTERNAL RAIL TRANSFER (2004 -> 1002)
export const settleExternalTransfer = async (req, res) => {
  const { id } = req.params;
  const rawUtr = req.body?.utrNumber;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid transfer ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let settledId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const existingPre = await Transfer.findById(id).session(session);
      if (!existingPre) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(req.user, existingPre.fromAccount, session);

      const finalUtr =
        typeof rawUtr === "string" && rawUtr.trim()
          ? rawUtr.trim().slice(0, 64)
          : existingPre.utrNumber ||
            `UTR${Date.now()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          paymentRail: { $ne: "internal" },
          status: "approved",
          settlementStatus: "queued",
        },
        {
          $set: {
            settlementStatus: "settled",
            utrNumber: finalUtr,
            settledBy: req.user._id,
            settledAt: now,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!transfer) {
        if (existingPre.paymentRail === "internal") {
          throw new LedgerError(
            "Internal transfers settle immediately and do not require clearing",
            400
          );
        }
        if (existingPre.settlementStatus === "settled") {
          throw new LedgerError("Transfer is already settled", 409);
        }
        throw new LedgerError(
          "Only approved external transfers queued for clearing can be settled",
          409
        );
      }

      if (transfer.transaction) {
        await Transaction.findByIdAndUpdate(
          transfer.transaction,
          { $set: { utrNumber: finalUtr, valueDate: now } },
          { session }
        );
      }

      await postExternalTransferSettlementGLJournal({
        transfer,
        utrNumber: finalUtr,
        postedBy: req.user._id,
        session,
      });

      settledId = transfer._id;
    });

    const populated = await populateTransferById(settledId);

    return res.status(200).json({
      success: true,
      message: "External payment settled against Bank Settlement Account",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Settle transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to settle transfer",
    });
  } finally {
    await session.endSession();
  }
};

// RETURN / FAIL EXTERNAL RAIL TRANSFER (REFUND TO CUSTOMER FROM 2004/1002)
export const returnExternalTransfer = async (req, res) => {
  const { id } = req.params;
  const { returnReason } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid transfer ID",
    });
  }

  if (typeof returnReason !== "string" || !returnReason.trim()) {
    return res.status(400).json({
      success: false,
      message: "Return reason is required",
    });
  }

  if (returnReason.trim().length > 500) {
    return res.status(400).json({
      success: false,
      message: "Return reason cannot exceed 500 characters",
    });
  }

  const session = await mongoose.startSession();

  try {
    let returnedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Transfer.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Transfer not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.fromAccount, session);

      const wasSettled = preCheck.settlementStatus === "settled";

      const transfer = await Transfer.findOneAndUpdate(
        {
          _id: id,
          paymentRail: { $ne: "internal" },
          status: "approved",
          settlementStatus: { $in: ["queued", "settled"] },
          reversalTransaction: null,
        },
        {
          $set: {
            status: "reversed",
            settlementStatus: "returned",
            returnedBy: req.user._id,
            returnedAt: now,
            returnReason: returnReason.trim(),
            reversedBy: req.user._id,
            reversedAt: now,
            reversalReason: `Rail return: ${returnReason.trim()}`.slice(0, 500),
            reversalTransaction: reversalTxId,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!transfer) {
        if (preCheck.paymentRail === "internal") {
          throw new LedgerError(
            "Only external payment rails can be marked returned",
            400
          );
        }
        if (preCheck.settlementStatus === "returned" || preCheck.reversalTransaction) {
          throw new LedgerError("Transfer has already been returned/refunded", 409);
        }
        throw new LedgerError(
          "Only approved external transfers can be marked returned",
          409
        );
      }

      const returnGlCode = wasSettled ? "1002" : "2004";
      const [refundTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            category: "reversal",
            channel: transfer.paymentRail,
            settlementGlCode: returnGlCode,
            counterpartyLabel: `${transfer.paymentRail.toUpperCase()} Return Refund (GL ${returnGlCode})`,
            utrNumber: transfer.utrNumber || "",
            valueDate: now,
            fromAccount: null,
            toAccount: transfer.fromAccount,
            amount: transfer.amount,
            amountPaise: transfer.amountPaise,
            currency: transfer.currency,
            description: `${transfer.paymentRail.toUpperCase()} return refund (${transfer.transferReference}): ${returnReason.trim()}`.slice(
              0,
              250
            ),
            status: "approved",
            initiatedBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: now,
            ledgerPosted: true,
            ledgerPostedAt: now,
          },
        ],
        { session }
      );

      await postTransactionToLedger({
        transaction: refundTx,
        postedBy: req.user._id,
        session,
      });

      if (transfer.transaction) {
        await Transaction.findByIdAndUpdate(
          transfer.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      returnedId = transfer._id;
    });

    const populated = await populateTransferById(returnedId);

    return res.status(200).json({
      success: true,
      message: "External payment returned and refunded to customer account",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Return transfer error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to process returned transfer",
    });
  } finally {
    await session.endSession();
  }
};
