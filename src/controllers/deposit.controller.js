import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import Deposit from "../models/Deposit.js";
import Transaction from "../models/Transaction.js";
import { postChequeClearanceGLJournal } from "../services/gl.service.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  computePayloadHash,
  getEffectiveSystemLimits,
} from "../services/branchScope.service.js";
import {
  assertAccountAllowsOperation,
  LedgerError,
  postTransactionToLedger,
} from "../services/ledger.service.js";
import {
  generateDepositReceiptNumber,
  generateDepositReference,
} from "../utils/generateDepositReference.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const MODE_TO_DEPOSIT_TYPE = {
  cash: "cash_deposit",
  cheque: "cheque_deposit",
  transfer: "transfer_deposit",
};

const DEPOSIT_POPULATE = [
  {
    path: "account",
    select: "accountNumber accountType status currency branch customer savingsProduct",
    populate: [
      { path: "branch", select: "branchCode branchName ifscCode" },
      { path: "customer", select: "customerCode fullName phone email taxIdType panMasked kycStatus" },
      { path: "savingsProduct", select: "productCode productName schemeCategory" },
    ],
  },
  { path: "customer", select: "customerCode fullName phone email taxIdType panMasked kycStatus" },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "verifiedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  { path: "clearedBy", select: "name employeeId" },
  { path: "bouncedBy", select: "name employeeId" },
  { path: "transaction", select: "referenceNumber status ledgerPosted channel utrNumber valueDate" },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

const normalizeDepositDoc = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  if (!obj.customer && obj.account?.customer) {
    obj.customer = obj.account.customer;
  }
  return obj;
};

const populateDepositById = async (id) => {
  const doc = await Deposit.findById(id).populate(DEPOSIT_POPULATE);
  return normalizeDepositDoc(doc);
};

// CREATE DEPOSIT REQUEST
export const createDeposit = async (req, res) => {
  try {
    const {
      accountId,
      paymentMode,
      depositType,
      amount,
      depositorName,
      isThirdParty,
      depositorPhone,
      depositorIdType,
      depositorIdNumber,
      cashDenominations,
      panDeclaration,
      panReference,
      chequeNumber,
      chequeDate,
      bankName,
      chequeIfsc,
      drawerName,
      transferRail,
      utrReference,
      remitterName,
      remitterBank,
      remarks,
    } = req.body;

    const payloadHash = computePayloadHash({
      accountId: String(accountId || ""),
      paymentMode: String(paymentMode || ""),
      amount: Number(amount) || 0,
      chequeNumber: paymentMode === "cheque" ? String(chequeNumber || "").trim() : "",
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

      const existing = await Deposit.findOne({ idempotencyKey }).populate(
        DEPOSIT_POPULATE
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
            message: "Idempotency key cannot be reused with different deposit details",
          });
        }

        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Deposit request already exists",
          data: existing,
        });
      }
    }

    if (!accountId || !mongoose.Types.ObjectId.isValid(accountId)) {
      return res.status(400).json({
        success: false,
        message: "Valid account ID is required",
      });
    }

    if (!MODE_TO_DEPOSIT_TYPE[paymentMode]) {
      return res.status(400).json({
        success: false,
        message: "Payment mode must be cash, cheque, or transfer",
      });
    }

    const expectedDepositType = MODE_TO_DEPOSIT_TYPE[paymentMode];
    if (depositType && depositType !== expectedDepositType) {
      return res.status(400).json({
        success: false,
        message: "Deposit type does not match payment mode",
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

    if (paymentMode === "cheque") {
      if (!chequeNumber?.trim() || !bankName?.trim()) {
        return res.status(400).json({
          success: false,
          message: "Cheque number and bank name are required for cheque deposits",
        });
      }
    }

    let parsedChequeDate = null;
    if (chequeDate) {
      parsedChequeDate = new Date(chequeDate);
      if (Number.isNaN(parsedChequeDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Please provide a valid cheque date",
        });
      }
      if (paymentMode === "cheque") {
        const staleCutoff = new Date();
        staleCutoff.setMonth(staleCutoff.getMonth() - 3);
        staleCutoff.setHours(0, 0, 0, 0);
        if (parsedChequeDate < staleCutoff) {
          return res.status(400).json({
            success: false,
            message: "Stale cheque: cheque date cannot be older than 3 months.",
          });
        }
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        if (parsedChequeDate > endOfToday) {
          return res.status(400).json({
            success: false,
            message: "Post-dated cheques cannot be accepted for immediate clearing.",
          });
        }
      }
    }

    const account = await Account.findById(accountId).populate(
      "customer",
      "homeBranch fullName panMasked taxIdType kycStatus"
    );
    if (!account) {
      return res.status(404).json({
        success: false,
        message: "Account not found",
      });
    }

    try {
      await assertAccountInUserBranch(req.user, account);
      assertAccountAllowsOperation(account, "credit");
    } catch (opErr) {
      return res.status(opErr.statusCode || 400).json({
        success: false,
        message: opErr.message,
      });
    }

    let normalizedDenominations = [];
    if (
      paymentMode === "cash" &&
      Array.isArray(cashDenominations) &&
      cashDenominations.length > 0
    ) {
      let tallyPaise = 0;
      for (const item of cashDenominations) {
        const denom = Number(item?.denomination);
        const cnt = Number(item?.count);
        if (!Number.isInteger(denom) || denom <= 0 || !Number.isInteger(cnt) || cnt < 0) {
          return res.status(400).json({
            success: false,
            message: "Cash denomination entries must contain positive notes and non-negative integer counts.",
          });
        }
        if (cnt > 0) {
          normalizedDenominations.push({ denomination: denom, count: cnt });
          tallyPaise += denom * cnt * 100;
        }
      }
      if (normalizedDenominations.length > 0 && tallyPaise !== amountPaise) {
        return res.status(400).json({
          success: false,
          message: `Cash denomination tally (₹${(tallyPaise / 100).toFixed(2)}) does not match deposit amount (₹${(amountPaise / 100).toFixed(2)}).`,
        });
      }
    }

    let resolvedPanDeclaration = "not_required";
    let resolvedPanRef = "";
    if (paymentMode === "cash" && amountPaise >= 5000000) {
      const custPanMasked = account.customer?.panMasked || "";
      if (panDeclaration === "form_60") {
        resolvedPanDeclaration = "form_60";
        resolvedPanRef = "FORM-60";
      } else if (panDeclaration === "pan_provided") {
        const cleanPan = String(panReference || "").trim().toUpperCase();
        if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
          return res.status(400).json({
            success: false,
            message: "Valid 10-character PAN (e.g. ABCDE1234F) is required when declaring PAN on the slip.",
          });
        }
        resolvedPanDeclaration = "pan_provided";
        resolvedPanRef = `${cleanPan.slice(0, 5)}****${cleanPan.slice(-1)}`;
      } else if (custPanMasked) {
        resolvedPanDeclaration = "pan_on_file";
        resolvedPanRef = custPanMasked;
      } else {
        return res.status(400).json({
          success: false,
          message:
            "Income Tax Rule 114B: Cash deposits of ₹50,000 or more require verified Customer PAN on file, valid PAN entry, or Form 60 declaration.",
        });
      }
    }

    const thirdPartyFlag = Boolean(isThirdParty);
    if (paymentMode === "cash" && thirdPartyFlag) {
      if (!depositorName?.trim() || (!depositorPhone?.trim() && !depositorIdNumber?.trim())) {
        return res.status(400).json({
          success: false,
          message:
            "Third-party cash deposits require Depositor Name and Mobile Number or ID Proof reference.",
        });
      }
    }

    const deposit = await Deposit.create({
      depositReference: generateDepositReference(),
      account: account._id,
      customer: account.customer?._id || account.customer,
      depositType: expectedDepositType,
      paymentMode,
      amount: paiseToRupees(amountPaise),
      amountPaise,
      depositorName:
        depositorName?.trim() ||
        (!thirdPartyFlag && account.customer?.fullName ? account.customer.fullName : ""),
      isThirdParty: thirdPartyFlag,
      depositorPhone: thirdPartyFlag ? String(depositorPhone || "").trim() : "",
      depositorIdType: thirdPartyFlag ? String(depositorIdType || "").trim() : "",
      depositorIdNumber: thirdPartyFlag ? String(depositorIdNumber || "").trim() : "",
      cashDenominations: normalizedDenominations,
      panDeclaration: resolvedPanDeclaration,
      panReference: resolvedPanRef,
      chequeNumber: paymentMode === "cheque" ? chequeNumber.trim() : "",
      chequeDate: paymentMode === "cheque" ? parsedChequeDate : null,
      bankName: paymentMode === "cheque" ? bankName.trim() : "",
      chequeIfsc: paymentMode === "cheque" ? String(chequeIfsc || "").trim().toUpperCase() : "",
      drawerName: paymentMode === "cheque" ? String(drawerName || "").trim() : "",
      transferRail: paymentMode === "transfer" ? String(transferRail || "").trim() : "",
      utrReference: paymentMode === "transfer" ? String(utrReference || "").trim() : "",
      remitterName: paymentMode === "transfer" ? String(remitterName || "").trim() : "",
      remitterBank: paymentMode === "transfer" ? String(remitterBank || "").trim() : "",
      remarks: remarks?.trim() || "",
      status: "pending",
      initiatedBy: req.user._id,
      ...(idempotencyKey ? { idempotencyKey, idempotencyHash: payloadHash } : {}),
    });

    const populatedDeposit = await populateDepositById(deposit._id);

    return res.status(201).json({
      success: true,
      message: "Deposit request created successfully",
      data: populatedDeposit,
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey) {
      const idempotencyKey = String(
        req.get("Idempotency-Key") ?? req.body.idempotencyKey
      ).trim();
      const existing = await Deposit.findOne({ idempotencyKey }).populate(
        DEPOSIT_POPULATE
      );

      if (
        existing &&
        existing.initiatedBy?._id?.toString() === req.user._id.toString()
      ) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Deposit request already exists",
          data: existing,
        });
      }

      return res.status(409).json({
        success: false,
        message: "Idempotency key is already in use",
      });
    }

    console.error("Create deposit error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create deposit request",
    });
  }
};

// GET ALL DEPOSITS
export const getDeposits = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );

    const {
      status,
      paymentMode,
      clearingStatus,
      reversalStatus,
      accountId,
      fromDate,
      toDate,
      search,
    } = req.query;
    const conditions = [];

    const branchFilter = await buildAccountBranchFilter(req.user, ["account"]);
    if (Object.keys(branchFilter).length > 0) {
      conditions.push(branchFilter);
    }

    if (status) {
      conditions.push({ status });
    }

    if (paymentMode) {
      conditions.push({ paymentMode });
    }

    if (clearingStatus) {
      conditions.push({ clearingStatus });
    }

    if (reversalStatus) {
      conditions.push({ reversalStatus });
    }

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
      conditions.push({ account: accountId });
    }

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = { $regex: escaped, $options: "i" };

      const [matchedAccounts, matchedCustomers] = await Promise.all([
        Account.find({ accountNumber: regex }).select("_id").limit(30).lean(),
        Customer.find({
          $or: [{ fullName: regex }, { customerCode: regex }],
        })
          .select("_id")
          .limit(30)
          .lean(),
      ]);

      const orClauses = [
        { depositReference: regex },
        { receiptNumber: regex },
        { chequeNumber: regex },
        { utrReference: regex },
        { depositorName: regex },
      ];
      if (matchedAccounts.length > 0) {
        orClauses.push({ account: { $in: matchedAccounts.map((a) => a._id) } });
      }
      if (matchedCustomers.length > 0) {
        orClauses.push({ customer: { $in: matchedCustomers.map((c) => c._id) } });
      }

      conditions.push({ $or: orClauses });
    }

    const filter = conditions.length > 0 ? { $and: conditions } : {};
    const branchOnlyFilter =
      Object.keys(branchFilter).length > 0 ? branchFilter : {};
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [deposits, total, summaryAgg] = await Promise.all([
      Deposit.find(filter)
        .populate(DEPOSIT_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),

      Deposit.countDocuments(filter),

      Deposit.aggregate([
        { $match: branchOnlyFilter },
        {
          $group: {
            _id: null,
            pendingCount: {
              $sum: {
                $cond: [{ $in: ["$status", ["pending", "verified"]] }, 1, 0],
              },
            },
            pendingClearingCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$clearingStatus", "pending_clearing"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            pendingClearingPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$clearingStatus", "pending_clearing"] },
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
            approvedTodayCashPaise: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "approved"] },
                      { $eq: ["$paymentMode", "cash"] },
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
      pendingClearingCount: rawSummary.pendingClearingCount || 0,
      pendingClearingAmount: (rawSummary.pendingClearingPaise || 0) / 100,
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayCashAmount: (rawSummary.approvedTodayCashPaise || 0) / 100,
    };

    return res.status(200).json({
      success: true,
      data: deposits.map(normalizeDepositDoc),
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("Get deposits error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch deposits",
    });
  }
};

// GET DEPOSIT BY ID
export const getDepositById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid deposit ID",
      });
    }

    const deposit = await populateDepositById(id);

    if (!deposit) {
      return res.status(404).json({
        success: false,
        message: "Deposit not found",
      });
    }

    await assertAccountInUserBranch(req.user, deposit.account?._id || deposit.account);

    return res.status(200).json({
      success: true,
      data: deposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get deposit details error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch deposit details",
    });
  }
};

// APPROVE DEPOSIT (ATOMIC LEDGER POSTING + RECEIPT)
export const approveDeposit = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";

      const preCheck = await Deposit.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);
      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const isCheque = preCheck.paymentMode === "cheque";
      const nextClearingStatus = isCheque
        ? "pending_clearing"
        : "not_applicable";
      const settlementGlCode =
        preCheck.paymentMode === "cash"
          ? "1001"
          : isCheque
            ? "1004"
            : "1002";

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          status: { $in: ["pending", "verified"] },
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: req.user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            clearingStatus: nextClearingStatus,
            approvedBy: req.user._id,
            approvedAt: now,
            receiptNumber: generateDepositReceiptNumber(),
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

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }

        if (
          req.user.role !== "super_admin" &&
          existing.initiatedBy.toString() === req.user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own deposit", 403);
        }

        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Deposit has already been posted to the ledger",
            409
          );
        }

        throw new LedgerError("Deposit is no longer pending approval", 409);
      }

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            category: "deposit",
            channel:
              deposit.paymentMode === "transfer" && deposit.transferRail
                ? deposit.transferRail
                : deposit.paymentMode,
            settlementGlCode,
            utrNumber: deposit.utrReference || "",
            counterpartyLabel: isCheque
              ? `Cheque #${deposit.chequeNumber || "Clearing"} (GL 1004)`
              : deposit.paymentMode === "cash"
                ? "Cash Counter (GL 1001)"
                : `Inward ${(deposit.transferRail || deposit.paymentMode).toUpperCase()}${deposit.remitterName ? ` — ${deposit.remitterName}` : ""} (GL ${settlementGlCode})`.slice(0, 180),
            valueDate: isCheque ? null : now,
            fromAccount: null,
            toAccount: deposit.account,
            amount: deposit.amount,
            amountPaise: deposit.amountPaise,
            currency: deposit.currency,
            description:
              deposit.remarks ||
              `${deposit.paymentMode.toUpperCase()} deposit (${deposit.depositReference})`,
            status: "approved",
            initiatedBy: deposit.initiatedBy,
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

      approvedId = deposit._id;
    });

    const populatedDeposit = await populateDepositById(approvedId);

    return res.status(200).json({
      success: true,
      message: "Deposit approved and posted to ledger",
      data: populatedDeposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve deposit error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve deposit",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT DEPOSIT
export const rejectDeposit = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid deposit ID",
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
    const preCheck = await Deposit.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Deposit not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const deposit = await Deposit.findOneAndUpdate(
      {
        _id: id,
        status: { $in: ["pending", "verified"] },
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
    ).populate(DEPOSIT_POPULATE);

    if (!deposit) {
      const existing = await Deposit.findById(id);

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Deposit not found",
        });
      }

      if (
        !isSuperAdmin &&
        existing.initiatedBy.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot reject your own deposit",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Deposit is no longer pending approval",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Deposit rejected successfully",
      data: deposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject deposit error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to reject deposit",
    });
  }
};

// REQUEST DEPOSIT REVERSAL (MAKER-CHECKER STEP 1)
export const reverseDeposit = async (req, res) => {
  try {
    const { id } = req.params;
    const { reversalReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid deposit ID",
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

    const preCheck = await Deposit.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Deposit not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);

    const deposit = await Deposit.findOneAndUpdate(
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
    ).populate(DEPOSIT_POPULATE);

    if (!deposit) {
      const existing = await Deposit.findById(id);
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Deposit not found",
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
          message: "Deposit has already been reversed",
        });
      }
      return res.status(409).json({
        success: false,
        message: "Only approved deposits can be requested for reversal",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Reversal request submitted for checker approval",
      data: deposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Request deposit reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to submit deposit reversal request",
    });
  }
};

// APPROVE DEPOSIT REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-POSTING)
export const approveDepositReversal = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";

      const preCheck = await Deposit.findById(id).session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);

      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const wasUnclearedCheque =
        preCheck.paymentMode === "cheque" &&
        preCheck.clearingStatus === "pending_clearing";
      const reversalGlCode =
        preCheck.paymentMode === "cash"
          ? "1001"
          : wasUnclearedCheque
            ? "1004"
            : "1002";

      const deposit = await Deposit.findOneAndUpdate(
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
            ...(wasUnclearedCheque ? { clearingStatus: "not_applicable" } : {}),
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

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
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
          throw new LedgerError("Deposit has already been reversed", 409);
        }

        throw new LedgerError(
          "No pending reversal request found for this deposit",
          409
        );
      }

      const [reversalTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            category: "reversal",
            channel: deposit.paymentMode,
            settlementGlCode: reversalGlCode,
            counterpartyLabel: `Deposit Reversal (GL ${reversalGlCode})`,
            valueDate: now,
            fromAccount: deposit.account,
            toAccount: null,
            amount: deposit.amount,
            amountPaise: deposit.amountPaise,
            currency: deposit.currency,
            description: `Reversal of deposit ${deposit.depositReference}: ${deposit.reversalReason}`,
            status: "approved",
            initiatedBy: deposit.reversalRequestedBy || req.user._id,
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
        skipMinBalance: wasUnclearedCheque,
        session,
      });

      if (deposit.transaction) {
        await Transaction.findByIdAndUpdate(
          deposit.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      reversedId = deposit._id;
    });

    const populatedDeposit = await populateDepositById(reversedId);

    return res.status(200).json({
      success: true,
      message: "Deposit reversal approved and contra-posted to ledger",
      data: populatedDeposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve deposit reversal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve deposit reversal",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT DEPOSIT REVERSAL REQUEST
export const rejectDepositReversal = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid deposit ID",
      });
    }

    if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
      });
    }

    const preCheck = await Deposit.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Deposit not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);

    const isSuperAdmin = req.user.role === "super_admin";
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const deposit = await Deposit.findOneAndUpdate(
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
    ).populate(DEPOSIT_POPULATE);

    if (!deposit) {
      const existing = await Deposit.findById(id);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Deposit not found" });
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
      message: "Deposit reversal request rejected",
      data: deposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject deposit reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject deposit reversal",
    });
  }
};

// CLEAR CHEQUE DEPOSIT (SETTLE 1004 -> 1002 & RELEASE UNCLEARED HOLD)
export const clearChequeDeposit = async (req, res) => {
  const { id } = req.params;
  const rawClearingRef = req.body?.clearingReference;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit ID",
    });
  }

  const clearingReference =
    typeof rawClearingRef === "string" && rawClearingRef.trim()
      ? rawClearingRef.trim().slice(0, 64)
      : `CLR${Date.now()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

  const session = await mongoose.startSession();

  try {
    let clearedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const preCheck = await Deposit.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          paymentMode: "cheque",
          status: "approved",
          clearingStatus: "pending_clearing",
        },
        {
          $set: {
            clearingStatus: "cleared",
            clearingReference,
            clearedBy: req.user._id,
            clearedAt: now,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }
        if (existing.paymentMode !== "cheque") {
          throw new LedgerError(
            "Only cheque deposits require clearing settlement",
            400
          );
        }
        if (existing.clearingStatus === "cleared") {
          throw new LedgerError("Cheque deposit is already cleared", 409);
        }
        throw new LedgerError(
          "Only approved cheques pending clearing can be cleared",
          409
        );
      }

      if (deposit.transaction) {
        await Transaction.findByIdAndUpdate(
          deposit.transaction,
          {
            $set: {
              valueDate: now,
              utrNumber: clearingReference,
            },
          },
          { session }
        );
      }

      await postChequeClearanceGLJournal({
        deposit,
        clearingReference,
        postedBy: req.user._id,
        session,
      });

      clearedId = deposit._id;
    });

    const populatedDeposit = await populateDepositById(clearedId);

    return res.status(200).json({
      success: true,
      message: "Cheque cleared and funds released to available balance",
      data: populatedDeposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Clear cheque deposit error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to clear cheque deposit",
    });
  } finally {
    await session.endSession();
  }
};

// BOUNCE / DISHONOUR CHEQUE DEPOSIT (CONTRA-POST 1004 & OPTIONAL BOUNCE FEE -> 4001)
export const bounceChequeDeposit = async (req, res) => {
  const { id } = req.params;
  const { bounceReason, bounceCharge } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid deposit ID",
    });
  }

  if (typeof bounceReason !== "string" || !bounceReason.trim()) {
    return res.status(400).json({
      success: false,
      message: "Bounce reason is required",
    });
  }

  if (bounceReason.trim().length > 500) {
    return res.status(400).json({
      success: false,
      message: "Bounce reason cannot exceed 500 characters",
    });
  }

  let bounceChargePaise = 0;
  if (
    bounceCharge !== undefined &&
    bounceCharge !== null &&
    String(bounceCharge).trim() !== "" &&
    Number(bounceCharge) !== 0
  ) {
    try {
      bounceChargePaise = rupeesToPaise(bounceCharge);
    } catch (validationError) {
      return res.status(400).json({
        success: false,
        message: validationError.message,
      });
    }
  }

  const session = await mongoose.startSession();

  try {
    let bouncedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();

      const preCheck = await Deposit.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Deposit not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);

      const deposit = await Deposit.findOneAndUpdate(
        {
          _id: id,
          paymentMode: "cheque",
          status: "approved",
          clearingStatus: "pending_clearing",
          reversalTransaction: null,
        },
        {
          $set: {
            status: "bounced",
            clearingStatus: "bounced",
            bouncedBy: req.user._id,
            bouncedAt: now,
            bounceReason: bounceReason.trim(),
            bounceChargePaise,
            reversalTransaction: reversalTxId,
          },
        },
        {
          new: true,
          runValidators: true,
          session,
        }
      );

      if (!deposit) {
        const existing = await Deposit.findById(id).session(session);
        if (!existing) {
          throw new LedgerError("Deposit not found", 404);
        }
        if (existing.paymentMode !== "cheque") {
          throw new LedgerError("Only cheque deposits can be bounced", 400);
        }
        if (existing.clearingStatus === "bounced" || existing.status === "bounced") {
          throw new LedgerError("Cheque deposit is already marked bounced", 409);
        }
        throw new LedgerError(
          "Only approved cheques pending clearing can be marked bounced",
          409
        );
      }

      const [reversalTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            category: "reversal",
            channel: "cheque",
            settlementGlCode: "1004",
            counterpartyLabel: `Cheque Bounce #${deposit.chequeNumber || ""} (GL 1004)`,
            valueDate: now,
            fromAccount: deposit.account,
            toAccount: null,
            amount: deposit.amount,
            amountPaise: deposit.amountPaise,
            currency: deposit.currency,
            description: `Cheque bounced (${deposit.depositReference}, #${deposit.chequeNumber}): ${bounceReason.trim()}`.slice(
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
        transaction: reversalTx,
        postedBy: req.user._id,
        skipMinBalance: true,
        session,
      });

      if (deposit.transaction) {
        await Transaction.findByIdAndUpdate(
          deposit.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      if (bounceChargePaise > 0) {
        const [feeTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType: "withdrawal",
              category: "fee_charge",
              channel: "system",
              settlementGlCode: "4001",
              counterpartyLabel: "Bank Fee Income (GL 4001)",
              valueDate: now,
              fromAccount: deposit.account,
              toAccount: null,
              amount: paiseToRupees(bounceChargePaise),
              amountPaise: bounceChargePaise,
              currency: deposit.currency,
              description: `Cheque bounce fee (${deposit.depositReference}, #${deposit.chequeNumber})`.slice(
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
          transaction: feeTx,
          postedBy: req.user._id,
          skipMinBalance: true,
          session,
        });
      }

      bouncedId = deposit._id;
    });

    const populatedDeposit = await populateDepositById(bouncedId);

    return res.status(200).json({
      success: true,
      message:
        bounceChargePaise > 0
          ? "Cheque marked bounced, uncleared credit reversed, and bounce fee posted"
          : "Cheque marked bounced and uncleared credit reversed",
      data: populatedDeposit,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Bounce cheque deposit error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to process bounced cheque",
    });
  } finally {
    await session.endSession();
  }
};
