import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import Transaction from "../models/Transaction.js";
import Withdrawal from "../models/Withdrawal.js";
import {
  assertAccountInUserBranch,
  buildAccountBranchFilter,
  computePayloadHash,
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
  generateWithdrawalReceiptNumber,
  generateWithdrawalReference,
} from "../utils/generateWithdrawalReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const WITHDRAWAL_POPULATE = [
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
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "cancelledBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  { path: "transaction", select: "referenceNumber status ledgerPosted channel utrNumber valueDate" },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

const normalizeWithdrawalDoc = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  if (!obj.customer && obj.account?.customer) {
    obj.customer = obj.account.customer;
  }
  return obj;
};

const populateWithdrawalById = async (id) => {
  const doc = await Withdrawal.findById(id).populate(WITHDRAWAL_POPULATE);
  return normalizeWithdrawalDoc(doc);
};

const formatRupeesLabel = (paise) =>
  `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

const checkWithdrawalLimits = async ({
  accountId,
  amountPaise,
  excludeWithdrawalId = null,
  session = null,
}) => {
  const sysLimits = await getEffectiveSystemLimits(session);
  const singleLimit = sysLimits.maxSingleWithdrawalPaise;
  if (singleLimit > 0 && amountPaise > singleLimit) {
    throw new LedgerError(
      `Single withdrawal cannot exceed ${formatRupeesLabel(singleLimit)}`,
      400
    );
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const match = {
    account: new mongoose.Types.ObjectId(accountId),
    status: { $in: ["pending", "approved"] },
    createdAt: { $gte: startOfDay },
  };

  if (excludeWithdrawalId) {
    match._id = { $ne: new mongoose.Types.ObjectId(excludeWithdrawalId) };
  }

  const agg = Withdrawal.aggregate([
    { $match: match },
    { $group: { _id: null, totalPaise: { $sum: "$amountPaise" } } },
  ]);

  if (session) {
    agg.session(session);
  }

  const accQuery = Account.findById(accountId)
    .populate("savingsProduct", "productName dailyWithdrawalLimitPaise")
    .lean();
  if (session) accQuery.session(session);

  const [todayRows, accountDoc] = await Promise.all([agg, accQuery]);
  const usedTodayPaise = todayRows[0]?.totalPaise || 0;
  const schemeDailyLimit = accountDoc?.savingsProduct?.dailyWithdrawalLimitPaise;
  const dailyLimit = Number.isInteger(schemeDailyLimit)
    ? schemeDailyLimit
    : sysLimits.dailyWithdrawalLimitPaise;

  if (dailyLimit === 0) {
    throw new LedgerError(
      `Withdrawals are disabled for the ${accountDoc?.savingsProduct?.productName || "selected"} scheme`,
      400
    );
  }

  if (usedTodayPaise + amountPaise > dailyLimit) {
    throw new LedgerError(
      `Daily withdrawal limit of ${formatRupeesLabel(dailyLimit)} exceeded`,
      400
    );
  }
};

// CREATE WITHDRAWAL REQUEST
export const createWithdrawal = async (req, res) => {
  try {
    const {
      accountId,
      withdrawalMode = "cash",
      amount,
      payeeName,
      isThirdParty,
      collectorPhone,
      collectorIdType,
      collectorIdNumber,
      signatureVerified,
      cashDenominations,
      panDeclaration,
      panReference,
      chequeNumber,
      chequeDate,
      chequeBearerType,
      transferRail,
      payoutReference,
      beneficiaryBank,
      beneficiaryAccount,
      beneficiaryIfsc,
      remarks,
    } = req.body;

    const payloadHash = computePayloadHash({
      accountId: String(accountId || ""),
      withdrawalMode: String(withdrawalMode || ""),
      amount: Number(amount) || 0,
      chequeNumber: withdrawalMode === "cheque" ? String(chequeNumber || "").trim() : "",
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

      const existing = await Withdrawal.findOne({ idempotencyKey }).populate(
        WITHDRAWAL_POPULATE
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
            message: "Idempotency key cannot be reused with different withdrawal details",
          });
        }

        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Withdrawal request already exists",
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

    if (!["cash", "cheque", "transfer"].includes(withdrawalMode)) {
      return res.status(400).json({
        success: false,
        message: "Withdrawal mode must be cash, cheque, or transfer",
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

    if (withdrawalMode === "cheque" && !chequeNumber?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Cheque number is required for cheque withdrawals",
      });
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
      if (withdrawalMode === "cheque") {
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
            message: "Post-dated cheques cannot be encashed before cheque date.",
          });
        }
      }
    }

    let normalizedDenominations = [];
    if (
      withdrawalMode === "cash" &&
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
          message: `Cash denomination tally (₹${(tallyPaise / 100).toFixed(2)}) does not match payout amount (₹${(amountPaise / 100).toFixed(2)}).`,
        });
      }
    }

    const thirdPartyFlag = Boolean(isThirdParty);
    if ((withdrawalMode === "cash" || withdrawalMode === "cheque") && thirdPartyFlag) {
      if (!payeeName?.trim() || (!collectorPhone?.trim() && !collectorIdNumber?.trim())) {
        return res.status(400).json({
          success: false,
          message:
            "Bearer / third-party payouts require Collector Name and Mobile Number or ID Proof reference.",
        });
      }
    }

    const session = await mongoose.startSession();
    let createdWithdrawalId = null;

    try {
      await session.withTransaction(async () => {
        await Account.updateOne(
          { _id: accountId },
          { $inc: { balanceLockVersion: 1 } },
          { session }
        );

        const account = await Account.findById(accountId)
          .populate("customer", "homeBranch fullName panMasked taxIdType kycStatus")
          .session(session);
        if (!account) {
          throw new LedgerError("Account not found", 404);
        }

        await assertAccountInUserBranch(req.user, account, session);
        assertAccountAllowsOperation(account, "debit");

        let resolvedPanDeclaration = "not_required";
        let resolvedPanRef = "";
        if (withdrawalMode === "cash" && amountPaise >= 5000000) {
          const custPanMasked = account.customer?.panMasked || "";
          if (panDeclaration === "form_60") {
            resolvedPanDeclaration = "form_60";
            resolvedPanRef = "FORM-60";
          } else if (panDeclaration === "pan_provided") {
            const cleanPan = String(panReference || "").trim().toUpperCase();
            if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
              throw new LedgerError(
                "Valid 10-character PAN (e.g. ABCDE1234F) is required when declaring PAN on a high-value cash payout.",
                400
              );
            }
            resolvedPanDeclaration = "pan_provided";
            resolvedPanRef = `${cleanPan.slice(0, 5)}****${cleanPan.slice(-1)}`;
          } else if (custPanMasked) {
            resolvedPanDeclaration = "pan_on_file";
            resolvedPanRef = custPanMasked;
          } else {
            throw new LedgerError(
              "High-value cash payout control: Cash withdrawals of ₹50,000 or more require Customer PAN on file, valid PAN entry, or Form 60 declaration.",
              400
            );
          }
        }

        await assertSufficientWithdrawableBalance({
          account,
          amountPaise,
          session,
        });

        await checkWithdrawalLimits({
          accountId: account._id,
          amountPaise,
          session,
        });

        const [created] = await Withdrawal.create(
          [
            {
              withdrawalReference: generateWithdrawalReference(),
              account: account._id,
              customer: account.customer?._id || account.customer,
              withdrawalMode,
              amount: paiseToRupees(amountPaise),
              amountPaise,
              payeeName:
                payeeName?.trim() ||
                (!thirdPartyFlag && account.customer?.fullName ? account.customer.fullName : ""),
              isThirdParty: thirdPartyFlag,
              collectorPhone: thirdPartyFlag ? String(collectorPhone || "").trim() : "",
              collectorIdType: thirdPartyFlag ? String(collectorIdType || "").trim() : "",
              collectorIdNumber: thirdPartyFlag ? String(collectorIdNumber || "").trim() : "",
              signatureVerified: Boolean(signatureVerified),
              cashDenominations: normalizedDenominations,
              panDeclaration: resolvedPanDeclaration,
              panReference: resolvedPanRef,
              chequeNumber: withdrawalMode === "cheque" ? chequeNumber.trim() : "",
              chequeDate: withdrawalMode === "cheque" ? parsedChequeDate : null,
              chequeBearerType:
                withdrawalMode === "cheque"
                  ? String(chequeBearerType || (thirdPartyFlag ? "bearer" : "self")).trim()
                  : "",
              transferRail: withdrawalMode === "transfer" ? String(transferRail || "").trim() : "",
              payoutReference: withdrawalMode === "transfer" ? String(payoutReference || "").trim() : "",
              beneficiaryBank: withdrawalMode === "transfer" ? String(beneficiaryBank || "").trim() : "",
              beneficiaryAccount: withdrawalMode === "transfer" ? String(beneficiaryAccount || "").trim() : "",
              beneficiaryIfsc: withdrawalMode === "transfer" ? String(beneficiaryIfsc || "").trim().toUpperCase() : "",
              remarks: remarks?.trim() || "",
              status: "pending",
              initiatedBy: req.user._id,
              ...(idempotencyKey ? { idempotencyKey, idempotencyHash: payloadHash } : {}),
            },
          ],
          { session }
        );
        createdWithdrawalId = created._id;
      });
    } finally {
      await session.endSession();
    }

    const populated = await populateWithdrawalById(createdWithdrawalId);

    return res.status(201).json({
      success: true,
      message: "Withdrawal request created successfully",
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
      const existing = await Withdrawal.findOne({ idempotencyKey }).populate(
        WITHDRAWAL_POPULATE
      );

      if (
        existing &&
        existing.initiatedBy?._id?.toString() === req.user._id.toString()
      ) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Withdrawal request already exists",
          data: existing,
        });
      }

      return res.status(409).json({
        success: false,
        message: "Idempotency key is already in use",
      });
    }

    console.error("Create withdrawal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create withdrawal request",
    });
  }
};

// GET ALL WITHDRAWALS
export const getWithdrawals = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );

    const {
      status,
      withdrawalMode,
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

    if (withdrawalMode) {
      conditions.push({ withdrawalMode });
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
        { withdrawalReference: regex },
        { receiptNumber: regex },
        { chequeNumber: regex },
        { payoutReference: regex },
        { payeeName: regex },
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

    const [withdrawals, total, summaryAgg] = await Promise.all([
      Withdrawal.find(filter)
        .populate(WITHDRAWAL_POPULATE)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),

      Withdrawal.countDocuments(filter),

      Withdrawal.aggregate([
        { $match: branchOnlyFilter },
        {
          $group: {
            _id: null,
            pendingCount: {
              $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] },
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
                      { $eq: ["$withdrawalMode", "cash"] },
                      { $gte: ["$approvedAt", startOfToday] },
                    ],
                  },
                  "$amountPaise",
                  0,
                ],
              },
            },
            approvedTodayTotalPaise: {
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
      reversalPendingCount: rawSummary.reversalPendingCount || 0,
      approvedTodayCashAmount: (rawSummary.approvedTodayCashPaise || 0) / 100,
      approvedTodayTotalAmount: (rawSummary.approvedTodayTotalPaise || 0) / 100,
    };

    return res.status(200).json({
      success: true,
      data: withdrawals.map(normalizeWithdrawalDoc),
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error("Get withdrawals error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch withdrawals",
    });
  }
};

// GET WITHDRAWAL BY ID
export const getWithdrawalById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid withdrawal ID",
      });
    }

    const withdrawal = await populateWithdrawalById(id);

    if (!withdrawal) {
      return res.status(404).json({
        success: false,
        message: "Withdrawal not found",
      });
    }

    await assertAccountInUserBranch(req.user, withdrawal.account?._id || withdrawal.account);

    return res.status(200).json({
      success: true,
      data: withdrawal,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get withdrawal details error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch withdrawal details",
    });
  }
};

// APPROVE WITHDRAWAL (ATOMIC LIMIT + BALANCE CHECK + LEDGER POSTING)
export const approveWithdrawal = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid withdrawal ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let approvedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const txId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";
      const preCheck = await Withdrawal.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Withdrawal not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);
      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const withdrawal = await Withdrawal.findOneAndUpdate(
        {
          _id: id,
          status: "pending",
          ledgerPosted: { $ne: true },
          ...(enforceMakerChecker ? { initiatedBy: { $ne: req.user._id } } : {}),
        },
        {
          $set: {
            status: "approved",
            approvedBy: req.user._id,
            approvedAt: now,
            receiptNumber: generateWithdrawalReceiptNumber(),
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

      if (!withdrawal) {
        const existing = await Withdrawal.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Withdrawal not found", 404);
        }

        if (
          req.user.role !== "super_admin" &&
          existing.initiatedBy.toString() === req.user._id.toString()
        ) {
          throw new LedgerError("You cannot approve your own withdrawal", 403);
        }

        if (existing.ledgerPosted) {
          throw new LedgerError(
            "Withdrawal has already been posted to the ledger",
            409
          );
        }

        throw new LedgerError("Withdrawal is no longer pending", 409);
      }

      await checkWithdrawalLimits({
        accountId: withdrawal.account,
        amountPaise: withdrawal.amountPaise,
        excludeWithdrawalId: withdrawal._id,
        session,
      });

      const [transaction] = await Transaction.create(
        [
          {
            _id: txId,
            referenceNumber: generateTransactionReference(),
            transactionType: "withdrawal",
            category: "withdrawal",
            channel:
              withdrawal.withdrawalMode === "transfer" && withdrawal.transferRail
                ? withdrawal.transferRail
                : withdrawal.withdrawalMode,
            settlementGlCode:
              withdrawal.withdrawalMode === "cash" ? "1001" : "1002",
            utrNumber: withdrawal.payoutReference || "",
            counterpartyLabel:
              withdrawal.withdrawalMode === "cash"
                ? "Cash Counter (GL 1001)"
                : withdrawal.withdrawalMode === "cheque"
                  ? `Cheque #${withdrawal.chequeNumber || "Counter"} Payout (GL 1002)`
                  : `${(withdrawal.transferRail || "Payout").toUpperCase()}${withdrawal.beneficiaryBank ? ` — ${withdrawal.beneficiaryBank}` : ""} (GL 1002)`.slice(0, 180),
            valueDate: now,
            fromAccount: withdrawal.account,
            toAccount: null,
            amount: withdrawal.amount,
            amountPaise: withdrawal.amountPaise,
            currency: withdrawal.currency,
            description:
              withdrawal.remarks ||
              `${withdrawal.withdrawalMode.toUpperCase()} withdrawal (${withdrawal.withdrawalReference})`,
            status: "approved",
            initiatedBy: withdrawal.initiatedBy,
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

      approvedId = withdrawal._id;
    });

    const populated = await populateWithdrawalById(approvedId);

    return res.status(200).json({
      success: true,
      message: "Withdrawal approved and posted to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve withdrawal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve withdrawal",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT WITHDRAWAL
export const rejectWithdrawal = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid withdrawal ID",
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
    const preCheck = await Withdrawal.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Withdrawal not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const withdrawal = await Withdrawal.findOneAndUpdate(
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
    ).populate(WITHDRAWAL_POPULATE);

    if (!withdrawal) {
      const existing = await Withdrawal.findById(id);

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Withdrawal not found",
        });
      }

      if (
        !isSuperAdmin &&
        existing.initiatedBy.toString() === req.user._id.toString()
      ) {
        return res.status(403).json({
          success: false,
          message: "You cannot reject your own withdrawal",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Withdrawal is no longer pending",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Withdrawal rejected successfully",
      data: withdrawal,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject withdrawal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to reject withdrawal",
    });
  }
};

// CANCEL PENDING WITHDRAWAL (BY MAKER)
export const cancelWithdrawal = async (req, res) => {
  try {
    const { id } = req.params;
    const { cancellationReason = "Cancelled by initiator" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid withdrawal ID",
      });
    }

    if (typeof cancellationReason !== "string" || !cancellationReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Cancellation reason is required",
      });
    }

    if (cancellationReason.trim().length > 500) {
      return res.status(400).json({
        success: false,
        message: "Cancellation reason cannot exceed 500 characters",
      });
    }

    const withdrawal = await Withdrawal.findOneAndUpdate(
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
    ).populate(WITHDRAWAL_POPULATE);

    if (!withdrawal) {
      const existing = await Withdrawal.findById(id);

      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Withdrawal not found",
        });
      }

      if (existing.initiatedBy.toString() !== req.user._id.toString()) {
        return res.status(403).json({
          success: false,
          message: "Only the initiating user can cancel this pending withdrawal",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Withdrawal is no longer pending",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Withdrawal cancelled successfully",
      data: withdrawal,
    });
  } catch (error) {
    console.error("Cancel withdrawal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to cancel withdrawal",
    });
  }
};

// REQUEST WITHDRAWAL REVERSAL (MAKER-CHECKER STEP 1)
export const reverseWithdrawal = async (req, res) => {
  try {
    const { id } = req.params;
    const { reversalReason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid withdrawal ID",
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

    const preCheck = await Withdrawal.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Withdrawal not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);

    const withdrawal = await Withdrawal.findOneAndUpdate(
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
    ).populate(WITHDRAWAL_POPULATE);

    if (!withdrawal) {
      const existing = await Withdrawal.findById(id);
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "Withdrawal not found",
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
          message: "Withdrawal has already been reversed",
        });
      }
      return res.status(409).json({
        success: false,
        message: "Only approved withdrawals can be requested for reversal",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Reversal request submitted for checker approval",
      data: withdrawal,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Request withdrawal reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to submit withdrawal reversal request",
    });
  }
};

// APPROVE WITHDRAWAL REVERSAL (MAKER-CHECKER STEP 2: ATOMIC CONTRA-CREDIT)
export const approveWithdrawalReversal = async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid withdrawal ID",
    });
  }

  const session = await mongoose.startSession();

  try {
    let reversedId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalTxId = new mongoose.Types.ObjectId();
      const isSuperAdmin = req.user.role === "super_admin";

      const preCheck = await Withdrawal.findById(id).select("account").session(session);
      if (!preCheck) {
        throw new LedgerError("Withdrawal not found", 404);
      }
      await assertAccountInUserBranch(req.user, preCheck.account, session);

      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

      const withdrawal = await Withdrawal.findOneAndUpdate(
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

      if (!withdrawal) {
        const existing = await Withdrawal.findById(id).session(session);

        if (!existing) {
          throw new LedgerError("Withdrawal not found", 404);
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
          throw new LedgerError("Withdrawal has already been reversed", 409);
        }

        throw new LedgerError(
          "No pending reversal request found for this withdrawal",
          409
        );
      }

      const [reversalTx] = await Transaction.create(
        [
          {
            _id: reversalTxId,
            referenceNumber: generateTransactionReference(),
            transactionType: "deposit",
            category: "reversal",
            channel: withdrawal.withdrawalMode,
            settlementGlCode:
              withdrawal.withdrawalMode === "cash" ? "1001" : "1002",
            counterpartyLabel: `Withdrawal Reversal (GL ${withdrawal.withdrawalMode === "cash" ? "1001" : "1002"})`,
            valueDate: now,
            fromAccount: null,
            toAccount: withdrawal.account,
            amount: withdrawal.amount,
            amountPaise: withdrawal.amountPaise,
            currency: withdrawal.currency,
            description: `Reversal of withdrawal ${withdrawal.withdrawalReference}: ${withdrawal.reversalReason}`,
            status: "approved",
            initiatedBy: withdrawal.reversalRequestedBy || req.user._id,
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

      if (withdrawal.transaction) {
        await Transaction.findByIdAndUpdate(
          withdrawal.transaction,
          { $set: { status: "reversed" } },
          { session }
        );
      }

      reversedId = withdrawal._id;
    });

    const populated = await populateWithdrawalById(reversedId);

    return res.status(200).json({
      success: true,
      message: "Withdrawal reversal approved and credited back to ledger",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Approve withdrawal reversal error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to approve withdrawal reversal",
    });
  } finally {
    await session.endSession();
  }
};

// REJECT WITHDRAWAL REVERSAL REQUEST
export const rejectWithdrawalReversal = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid withdrawal ID",
      });
    }

    if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required",
      });
    }

    const preCheck = await Withdrawal.findById(id).select("account").lean();
    if (!preCheck) {
      return res.status(404).json({
        success: false,
        message: "Withdrawal not found",
      });
    }
    await assertAccountInUserBranch(req.user, preCheck.account);

    const isSuperAdmin = req.user.role === "super_admin";
    const { makerCheckerMandatory } = await getEffectiveSystemLimits();
    const enforceMakerChecker = !isSuperAdmin && makerCheckerMandatory;

    const withdrawal = await Withdrawal.findOneAndUpdate(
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
    ).populate(WITHDRAWAL_POPULATE);

    if (!withdrawal) {
      const existing = await Withdrawal.findById(id);
      if (!existing) {
        return res.status(404).json({ success: false, message: "Withdrawal not found" });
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
      message: "Withdrawal reversal request rejected",
      data: withdrawal,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reject withdrawal reversal error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject withdrawal reversal",
    });
  }
};
