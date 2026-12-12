import mongoose from "mongoose";
import Account from "../models/Account.js";
import Deposit from "../models/Deposit.js";
import Loan from "../models/Loan.js";
import Transaction from "../models/Transaction.js";
import Transfer from "../models/Transfer.js";
import Withdrawal from "../models/Withdrawal.js";
import { PERMISSIONS } from "../config/permissions.js";
import {
  ACCOUNT_LIFECYCLE_CUSTOMER_POPULATE,
  ACCOUNT_LIFECYCLE_JOINT_POPULATE,
  ACCOUNT_POPULATE,
  ACCOUNT_STATUSES,
  assertAccountBranchAccess,
  assertHolderKycDocuments,
  buildAccountBranchScopeFilter,
  formatAccountForUser,
  FREEZE_TYPES,
  isMakerCheckerRequired,
  MANUAL_ACCOUNT_TYPES,
  mapAccountWithBreakdown,
  parseAndValidateNominee,
} from "./accountValidation.service.js";
import { hasRolePermission } from "./branchScope.service.js";
import {
  getAccountBalanceBreakdownPaise,
  getAccountBalancePaise,
  LedgerError,
  postTransactionToLedger,
} from "./ledger.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { sendAccountLifecycleEmail } from "../utils/emailService.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const loadAccountForLifecycle = async (accountId) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }
  const account = await Account.findById(accountId)
    .populate(ACCOUNT_LIFECYCLE_CUSTOMER_POPULATE)
    .populate(ACCOUNT_LIFECYCLE_JOINT_POPULATE);
  if (!account) {
    throw new LedgerError("Account not found.", 404);
  }
  return account;
};

const assertNoClosureBlockers = async (accountId, session) => {
  const [
    pendingDeposit,
    pendingWithdrawal,
    pendingTransfer,
    pendingTransaction,
    activeLoan,
  ] = await Promise.all([
    Deposit.exists({ account: accountId, status: "pending" }).session(session),
    Withdrawal.exists({ account: accountId, status: "pending" }).session(session),
    Transfer.exists({
      $or: [{ fromAccount: accountId }, { toAccount: accountId }],
      status: "pending",
    }).session(session),
    Transaction.exists({
      $or: [{ fromAccount: accountId }, { toAccount: accountId }],
      status: "pending",
    }).session(session),
    Loan.exists({
      disbursementAccount: accountId,
      status: { $in: ["applied", "approved", "disbursed"] },
    }).session(session),
  ]);

  if (pendingDeposit || pendingWithdrawal || pendingTransfer || pendingTransaction) {
    throw new LedgerError(
      "Cannot close account while pending deposits, withdrawals, or transfers exist.",
      409
    );
  }

  if (activeLoan) {
    throw new LedgerError(
      "Cannot close account linked to an active or pending loan.",
      409
    );
  }
};

export const applyPendingDecision = async ({ account, decision, reason, user }) => {
  const makerChecker = await isMakerCheckerRequired();
  if (
    makerChecker &&
    user?.role !== "super_admin" &&
    String(account.createdBy) === String(user._id)
  ) {
    throw new LedgerError(
      "Maker-checker violation: you cannot approve or reject an account you created.",
      403
    );
  }

  const now = new Date();
  const previousStatus = account.status;

  if (decision === "active") {
    if (
      !account.customer ||
      account.customer.status !== "active" ||
      account.customer.approvalStatus !== "approved" ||
      account.customer.membershipStatus !== "active" ||
      account.customer.kycStatus !== "verified"
    ) {
      throw new LedgerError(
        "Customer must remain an active paid member, approved, and KYC-verified to activate this account.",
        400
      );
    }

    assertHolderKycDocuments(account.customer, "Primary customer");

    if (account.accountMode === "joint" && Array.isArray(account.jointHolders)) {
      for (const holder of account.jointHolders) {
        const co = holder.customer;
        if (
          !co ||
          co.status !== "active" ||
          co.approvalStatus !== "approved" ||
          co.membershipStatus !== "active" ||
          co.kycStatus !== "verified"
        ) {
          throw new LedgerError(
            "All joint co-holders must remain active paid members, approved, and KYC-verified to activate this account.",
            400
          );
        }
        assertHolderKycDocuments(co, `Joint co-holder (${co.fullName || "Co-Holder"})`);
      }
    }

    if (account.customer.pepFlag || account.customer.riskCategory === "high") {
      const eddNote = String(account.eddRemarks || "").trim();
      if (eddNote.length < 10) {
        throw new LedgerError(
          "Enhanced Due Diligence (EDD) remarks are required before activating a High-Risk or PEP account.",
          400
        );
      }
      account.eddVerifiedBy = user._id;
      account.eddVerifiedAt = now;
    }

    const cleanReason = (reason || "Account approved and activated").trim();
    account.status = "active";
    account.openedAt = account.openedAt || now;
    account.approvedBy = user._id;
    account.approvedAt = now;
    account.statusReason = cleanReason;
    account.updatedBy = user._id;
    account.statusHistory.push({
      status: "active",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: user._id,
      changedAt: now,
    });
  } else {
    const cleanReason = String(reason || "").trim();
    if (cleanReason.length < 5) {
      throw new LedgerError(
        "A rejection reason (minimum 5 characters) is required.",
        400
      );
    }
    account.status = "rejected";
    account.rejectedBy = user._id;
    account.rejectedAt = now;
    account.rejectionReason = cleanReason;
    account.statusReason = cleanReason;
    account.updatedBy = user._id;
    account.statusHistory.push({
      status: "rejected",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: user._id,
      changedAt: now,
    });
  }

  await account.save();

  if (decision === "rejected" && account.initialDeposit?.deposit) {
    const depId =
      account.initialDeposit.deposit?._id || account.initialDeposit.deposit;
    await Deposit.findOneAndUpdate(
      { _id: depId, status: { $in: ["pending", "verified"] } },
      {
        $set: {
          status: "rejected",
          rejectedBy: user._id,
          rejectedAt: now,
          rejectionReason: `Account application rejected: ${account.rejectionReason}`.slice(
            0,
            500
          ),
        },
      }
    );
  }

  return account;
};

export const decidePendingAccount = async ({ accountId, decision, reason, user }) => {
  const account = await loadAccountForLifecycle(accountId);
  await assertAccountBranchAccess(user, account);

  if (account.status !== "pending") {
    throw new LedgerError(
      decision === "active"
        ? "Only pending account applications can be approved."
        : "Only pending account applications can be rejected.",
      409
    );
  }

  await applyPendingDecision({ account, decision, reason, user });

  const populated = await Account.findById(account._id)
    .populate(ACCOUNT_POPULATE)
    .lean();

  const notification = await sendAccountLifecycleEmail({
    customer: populated?.customer,
    account: populated,
    event: decision === "active" ? "approved" : "rejected",
    reason:
      reason ||
      (decision === "active" ? populated?.statusReason : populated?.rejectionReason),
  });

  return {
    message:
      decision === "active"
        ? "Account approved and activated successfully."
        : "Account application rejected.",
    notification,
    data: formatAccountForUser(populated, user),
  };
};

export const changeAccountStatus = async ({
  accountId,
  status,
  reason = "",
  freezeType = "total_freeze",
  user,
}) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }
  if (!status || !ACCOUNT_STATUSES.includes(status)) {
    throw new LedgerError("Invalid account status.", 400);
  }

  const allowedTransitions = {
    pending: ["active", "rejected"],
    active: ["frozen", "closed"],
    inactive: ["frozen", "closed"],
    dormant: ["frozen", "closed"],
    frozen: ["active", "closed"],
    rejected: [],
    closed: [],
  };

  const account = await loadAccountForLifecycle(accountId);
  await assertAccountBranchAccess(user, account);

  if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
    throw new LedgerError(
      "Term deposit accounts must be managed through the Term Deposits module.",
      400
    );
  }

  if (!allowedTransitions[account.status]?.includes(status)) {
    throw new LedgerError(
      `Cannot change account status from ${account.status} to ${status}.`,
      400
    );
  }

  if (account.status === "pending") {
    if (!hasRolePermission(user?.role, PERMISSIONS.ACCOUNT_APPROVE)) {
      throw new LedgerError(
        "You do not have permission to approve or reject accounts.",
        403
      );
    }
    await applyPendingDecision({ account, decision: status, reason, user });
    const populated = await Account.findById(account._id)
      .populate(ACCOUNT_POPULATE)
      .lean();
    const notification = await sendAccountLifecycleEmail({
      customer: populated?.customer,
      account: populated,
      event: status === "active" ? "approved" : "rejected",
      reason: reason || populated?.statusReason,
    });
    return {
      message:
        status === "active"
          ? "Account approved and activated successfully."
          : "Account application rejected.",
      notification,
      data: formatAccountForUser(populated, user),
    };
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid reason (minimum 5 characters) is required for this status change.",
      400
    );
  }

  const now = new Date();
  const previousStatus = account.status;

  if (status === "frozen") {
    if (!FREEZE_TYPES.includes(freezeType)) {
      throw new LedgerError(
        "Invalid freeze type. Use debit_freeze, credit_freeze, or total_freeze.",
        400
      );
    }
    account.status = "frozen";
    account.freezeType = freezeType;
    account.frozenBy = user._id;
    account.frozenAt = now;
    account.statusReason = cleanReason;
    account.updatedBy = user._id;
    account.statusHistory.push({
      status: "frozen",
      previousStatus,
      freezeType,
      reason: cleanReason,
      changedBy: user._id,
      changedAt: now,
    });
    await account.save();
  } else if (status === "active") {
    account.status = "active";
    account.freezeType = "";
    account.statusReason = cleanReason;
    account.updatedBy = user._id;
    account.statusHistory.push({
      status: "active",
      previousStatus,
      freezeType: "",
      reason: cleanReason,
      changedBy: user._id,
      changedAt: now,
    });
    await account.save();
  } else if (status === "closed") {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const lockedAccount = await Account.findById(account._id).session(session);
        if (
          !lockedAccount ||
          !["active", "inactive", "dormant", "frozen"].includes(lockedAccount.status)
        ) {
          throw new LedgerError("Account is not in a closable state.", 409);
        }

        if ((lockedAccount.lienAmountPaise || 0) > 0) {
          throw new LedgerError(
            "Cannot close account while an active lien/hold is placed on it.",
            400
          );
        }

        const balancePaise = await getAccountBalancePaise(lockedAccount._id, session);
        if (balancePaise !== 0) {
          throw new LedgerError(
            `Cannot close account with non-zero balance (₹${paiseToRupees(balancePaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })}). Please settle remaining funds first.`,
            400
          );
        }

        await assertNoClosureBlockers(lockedAccount._id, session);

        const prevLockedStatus = lockedAccount.status;
        lockedAccount.status = "closed";
        lockedAccount.freezeType = "";
        lockedAccount.closedBy = user._id;
        lockedAccount.closedAt = now;
        lockedAccount.statusReason = cleanReason;
        lockedAccount.updatedBy = user._id;
        lockedAccount.statusHistory.push({
          status: "closed",
          previousStatus: prevLockedStatus,
          freezeType: "",
          reason: cleanReason,
          changedBy: user._id,
          changedAt: now,
        });
        await lockedAccount.save({ session });
      });
    } finally {
      await session.endSession();
    }
  }

  const populated = await Account.findById(account._id)
    .populate(ACCOUNT_POPULATE)
    .lean();

  const lifecycleEvent =
    status === "frozen"
      ? "frozen"
      : status === "closed"
        ? "closed"
        : previousStatus === "frozen" && status === "active"
          ? "unfrozen"
          : null;

  const notification = lifecycleEvent
    ? await sendAccountLifecycleEmail({
        customer: populated?.customer,
        account: populated,
        event: lifecycleEvent,
        reason: cleanReason,
        freezeType: status === "frozen" ? freezeType : "",
      })
    : null;

  return {
    message: "Account status updated successfully.",
    ...(notification ? { notification } : {}),
    data: formatAccountForUser(populated, user),
  };
};

export const updateLienOnAccount = async ({
  accountId,
  lienAmount,
  lienAmountPaise: rawLienPaise,
  reason = "",
  user,
}) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid reason (minimum 5 characters) is required for lien changes.",
      400
    );
  }

  let nextLienPaise;
  if (rawLienPaise !== undefined && rawLienPaise !== null && rawLienPaise !== "") {
    const parsed = Number(rawLienPaise);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new LedgerError(
        "Lien amount in paise must be a non-negative integer.",
        400
      );
    }
    nextLienPaise = parsed;
  } else if (lienAmount !== undefined && lienAmount !== null && lienAmount !== "") {
    const num = Number(lienAmount);
    if (!Number.isFinite(num) || num < 0) {
      throw new LedgerError("Lien amount must be zero or positive.", 400);
    }
    nextLienPaise = num === 0 ? 0 : rupeesToPaise(num);
  } else {
    throw new LedgerError(
      "Lien amount is required (pass 0 to release an existing lien).",
      400
    );
  }

  const account = await loadAccountForLifecycle(accountId);
  await assertAccountBranchAccess(user, account);

  if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
    throw new LedgerError(
      "Liens can only be managed on transactional savings accounts here.",
      400
    );
  }
  if (!["active", "inactive", "dormant", "frozen"].includes(account.status)) {
    throw new LedgerError(`Cannot manage lien on a ${account.status} account.`, 400);
  }

  const now = new Date();
  account.lienAmountPaise = nextLienPaise;
  account.lienReason = nextLienPaise > 0 ? cleanReason : "";
  account.lienUpdatedBy = user._id;
  account.lienUpdatedAt = now;
  account.updatedBy = user._id;
  account.statusHistory.push({
    status: account.status,
    previousStatus: account.status,
    freezeType: account.freezeType || "",
    reason: `Lien ${nextLienPaise === 0 ? "released" : `set to ₹${paiseToRupees(nextLienPaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`}: ${cleanReason}`.slice(
      0,
      300
    ),
    changedBy: user._id,
    changedAt: now,
  });

  await account.save();

  const [populated, breakdown] = await Promise.all([
    Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
    getAccountBalanceBreakdownPaise(account),
  ]);

  return {
    message:
      nextLienPaise === 0
        ? "Account lien released successfully."
        : "Account lien updated successfully.",
    data: formatAccountForUser(mapAccountWithBreakdown(populated, breakdown), user),
  };
};

export const reactivateDormantAccount = async ({ accountId, reason = "", user }) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A reactivation reason (minimum 5 characters) is required.",
      400
    );
  }

  const account = await loadAccountForLifecycle(accountId);
  await assertAccountBranchAccess(user, account);

  if (!["inactive", "dormant"].includes(account.status)) {
    throw new LedgerError(
      "Only inactive or dormant accounts can be reactivated.",
      409
    );
  }

  if (
    !account.customer ||
    account.customer.status !== "active" ||
    account.customer.kycStatus !== "verified"
  ) {
    throw new LedgerError(
      "Customer must be active with verified KYC before reactivating an inactive/dormant account.",
      400
    );
  }

  const now = new Date();
  const previousStatus = account.status;
  account.status = "active";
  account.dormantMarkedAt = null;
  account.lastCustomerTransactionAt = now;
  account.statusReason = cleanReason;
  account.updatedBy = user._id;
  account.statusHistory.push({
    status: "active",
    previousStatus,
    freezeType: "",
    reason: cleanReason,
    changedBy: user._id,
    changedAt: now,
  });

  await account.save();

  const [populated, breakdown] = await Promise.all([
    Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
    getAccountBalanceBreakdownPaise(account),
  ]);

  const notification = await sendAccountLifecycleEmail({
    customer: populated?.customer,
    account: populated,
    event: "reactivated",
    reason: cleanReason,
  });

  return {
    message: "Account reactivated successfully.",
    notification,
    data: formatAccountForUser(mapAccountWithBreakdown(populated, breakdown), user),
  };
};

export const executeDormancyScan = async ({ user }) => {
  const branchScope = await buildAccountBranchScopeFilter(user);
  const now = new Date();

  const inactiveCutoff = new Date(now);
  inactiveCutoff.setMonth(inactiveCutoff.getMonth() - 12);

  const dormantCutoff = new Date(now);
  dormantCutoff.setMonth(dormantCutoff.getMonth() - 24);

  const candidates = await Account.find({
    ...branchScope,
    accountType: { $in: ["savings", "current"] },
    status: { $in: ["active", "inactive"] },
  })
    .populate({
      path: "customer",
      select: "fullName customerCode email communicationPreference homeBranch",
      populate: { path: "homeBranch", select: "branchCode branchName ifscCode" },
    })
    .populate("branch", "branchCode branchName ifscCode")
    .populate("savingsProduct", "productName");

  let markedInactive = 0;
  let markedDormant = 0;
  const emailTasks = [];

  for (const acc of candidates) {
    const lastActivity = acc.lastCustomerTransactionAt || acc.openedAt || acc.createdAt;
    if (!lastActivity) continue;

    if (lastActivity <= dormantCutoff) {
      const previousStatus = acc.status;
      acc.status = "dormant";
      acc.dormantMarkedAt = now;
      acc.statusReason =
        "Marked dormant after 24+ months without customer transactions";
      acc.updatedBy = user._id;
      acc.statusHistory.push({
        status: "dormant",
        previousStatus,
        freezeType: "",
        reason: acc.statusReason,
        changedBy: user._id,
        changedAt: now,
      });
      await acc.save();
      markedDormant += 1;
      emailTasks.push(
        sendAccountLifecycleEmail({
          customer: acc.customer,
          account: acc,
          event: "dormant",
          reason: acc.statusReason,
        })
      );
    } else if (acc.status === "active" && lastActivity <= inactiveCutoff) {
      acc.status = "inactive";
      acc.statusReason =
        "Marked inactive after 12+ months without customer transactions";
      acc.updatedBy = user._id;
      acc.statusHistory.push({
        status: "inactive",
        previousStatus: "active",
        freezeType: "",
        reason: acc.statusReason,
        changedBy: user._id,
        changedAt: now,
      });
      await acc.save();
      markedInactive += 1;
      emailTasks.push(
        sendAccountLifecycleEmail({
          customer: acc.customer,
          account: acc,
          event: "inactive",
          reason: acc.statusReason,
        })
      );
    }
  }

  const emailResults = await Promise.allSettled(emailTasks);
  let emailsSent = 0;
  let emailsSkipped = 0;
  for (const resItem of emailResults) {
    if (resItem.status === "fulfilled" && resItem.value?.delivered) {
      emailsSent += 1;
    } else {
      emailsSkipped += 1;
    }
  }

  return {
    message: `Dormancy scan complete: ${markedInactive} marked inactive, ${markedDormant} marked dormant (${emailsSent} alert email(s) sent).`,
    data: {
      scanned: candidates.length,
      markedInactive,
      markedDormant,
      emailsSent,
      emailsSkipped,
    },
  };
};

export const settleAndCloseAccount = async ({
  accountId,
  settlementMode = "cash",
  targetAccountId,
  reason = "",
  user,
}) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid closure reason (minimum 5 characters) is required.",
      400
    );
  }
  if (!["cash", "transfer"].includes(settlementMode)) {
    throw new LedgerError("Settlement mode must be cash or transfer.", 400);
  }
  if (settlementMode === "transfer" && !mongoose.isValidObjectId(targetAccountId)) {
    throw new LedgerError(
      "A valid target account ID is required for transfer settlement.",
      400
    );
  }

  const session = await mongoose.startSession();
  let closedAccountId = null;
  let settledAmountPaise = 0;

  try {
    await session.withTransaction(async () => {
      const account = await Account.findById(accountId)
        .populate("customer", "homeBranch")
        .session(session);

      if (!account) {
        throw new LedgerError("Account not found.", 404);
      }

      await assertAccountBranchAccess(user, account);

      if (!MANUAL_ACCOUNT_TYPES.includes(account.accountType)) {
        throw new LedgerError(
          "Term deposit accounts must be settled and closed via the Term Deposits module.",
          400
        );
      }
      if (!["active", "inactive", "dormant", "frozen"].includes(account.status)) {
        throw new LedgerError("Account is not in a closable state.", 409);
      }
      if ((account.lienAmountPaise || 0) > 0) {
        throw new LedgerError(
          "Release the active lien on this account before settling and closing it.",
          400
        );
      }

      await assertNoClosureBlockers(account._id, session);

      const balancePaise = await getAccountBalancePaise(account._id, session);
      const now = new Date();

      if (balancePaise > 0) {
        if (!["active", "inactive"].includes(account.status)) {
          throw new LedgerError(
            `Account is ${account.status} with a balance. Unfreeze or reactivate it before settling funds.`,
            400
          );
        }

        if (
          settlementMode === "transfer" &&
          String(targetAccountId) === String(account._id)
        ) {
          throw new LedgerError(
            "Target settlement account cannot be the same as the closing account.",
            400
          );
        }

        const [settlementTx] = await Transaction.create(
          [
            {
              referenceNumber: generateTransactionReference(),
              transactionType:
                settlementMode === "transfer" ? "transfer" : "withdrawal",
              fromAccount: account._id,
              toAccount: settlementMode === "transfer" ? targetAccountId : null,
              amount: paiseToRupees(balancePaise),
              amountPaise: balancePaise,
              currency: account.currency || "INR",
              description: `Account closure settlement (${account.accountNumber}): ${cleanReason}`.slice(
                0,
                250
              ),
              status: "approved",
              initiatedBy: user._id,
              approvedBy: user._id,
              approvedAt: now,
              ledgerPosted: true,
              ledgerPostedAt: now,
            },
          ],
          { session }
        );

        await postTransactionToLedger({
          transaction: settlementTx,
          postedBy: user._id,
          session,
          skipMinBalance: true,
        });
        settledAmountPaise = balancePaise;
      }

      const previousStatus = account.status;
      account.status = "closed";
      account.freezeType = "";
      account.closedBy = user._id;
      account.closedAt = now;
      account.statusReason = cleanReason;
      account.updatedBy = user._id;
      account.statusHistory.push({
        status: "closed",
        previousStatus,
        freezeType: "",
        reason: cleanReason,
        changedBy: user._id,
        changedAt: now,
      });
      await account.save({ session });
      closedAccountId = account._id;
    });
  } finally {
    await session.endSession();
  }

  const populated = await Account.findById(closedAccountId)
    .populate(ACCOUNT_POPULATE)
    .lean();

  const settlementNote =
    settledAmountPaise > 0
      ? `Final balance of ₹${paiseToRupees(settledAmountPaise).toLocaleString("en-IN", { minimumFractionDigits: 2 })} settled via ${settlementMode}.`
      : "Balance at closure was ₹0.00.";

  const notification = await sendAccountLifecycleEmail({
    customer: populated?.customer,
    account: populated,
    event: "closed",
    reason: cleanReason,
    settlementNote,
  });

  return {
    message: "Account settled and closed successfully.",
    notification,
    data: formatAccountForUser(
      {
        ...populated,
        balancePaise: 0,
        balance: 0,
        pendingHoldPaise: 0,
        pendingHold: 0,
        unclearedChequePaise: 0,
        unclearedCheque: 0,
        lienAmountPaise: 0,
        lienAmount: 0,
        availableBalancePaise: 0,
        availableBalance: 0,
        withdrawableBalancePaise: 0,
        withdrawableBalance: 0,
      },
      user
    ),
  };
};

export const changeAccountNominee = async ({
  accountId,
  nominee,
  nomineeOptOut = false,
  reason = "",
  user,
}) => {
  if (!mongoose.isValidObjectId(accountId)) {
    throw new LedgerError("Invalid account ID.", 400);
  }

  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 5) {
    throw new LedgerError(
      "A valid reason (minimum 5 characters) is required for nominee changes.",
      400
    );
  }

  const account = await loadAccountForLifecycle(accountId);
  await assertAccountBranchAccess(user, account);

  if (["closed", "rejected"].includes(account.status)) {
    throw new LedgerError(
      `Cannot update nominee on a ${account.status} account.`,
      400
    );
  }
  if (account.accountMode === "corporate" && !nomineeOptOut) {
    throw new LedgerError(
      "Personal nomination (Form DA-1) is not applicable to Corporate accounts.",
      400
    );
  }

  const parsed = parseAndValidateNominee({
    nominee,
    nomineeOptOut,
    requireExplicitChoice: true,
  });

  const now = new Date();
  account.nomineeOptOut = parsed.nomineeOptOut;
  account.nominee = parsed.nominee;
  account.nomineeUpdatedAt = now;
  account.nomineeUpdatedBy = user._id;
  account.updatedBy = user._id;
  account.statusHistory.push({
    status: account.status,
    previousStatus: account.status,
    freezeType: account.freezeType || "",
    reason: `${parsed.nomineeOptOut ? "Nominee opted out" : `Nominee updated (${parsed.nominee.name})`}: ${cleanReason}`.slice(
      0,
      300
    ),
    changedBy: user._id,
    changedAt: now,
  });

  await account.save();

  const [populated, breakdown] = await Promise.all([
    Account.findById(account._id).populate(ACCOUNT_POPULATE).lean(),
    getAccountBalanceBreakdownPaise(account),
  ]);

  const notification = await sendAccountLifecycleEmail({
    customer: populated?.customer,
    account: populated,
    event: "nominee_updated",
    reason: `${parsed.nomineeOptOut ? "Nominee opt-out declared" : `Nominee: ${parsed.nominee.name}`}. ${cleanReason}`,
  });

  return {
    message: parsed.nomineeOptOut
      ? "Nominee opt-out recorded successfully."
      : "Nominee details updated successfully.",
    notification,
    data: formatAccountForUser(mapAccountWithBreakdown(populated, breakdown), user),
  };
};
