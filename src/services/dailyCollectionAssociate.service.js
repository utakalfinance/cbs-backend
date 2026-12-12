import mongoose from "mongoose";
import Account from "../models/Account.js";
import Customer from "../models/Customer.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import SavingsProduct from "../models/SavingsProduct.js";
import TermDepositProduct from "../models/TermDepositProduct.js";
import User from "../models/user.model.js";
import WebsiteMember from "../models/WebsiteMember.js";
import { ensureDefaultTermDepositProducts } from "../controllers/termDepositProduct.controller.js";
import { canBypassBranchScope, resolveUserBranch } from "./branchScope.service.js";
import { LedgerError } from "./ledger.service.js";
import { calculateLatePenaltyPaise } from "./loanCalc.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import { paiseToRupees } from "../utils/money.js";

export const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const listAssociatesForUser = async () => {
  const [websiteAssociates, associateUsers] = await Promise.all([
    WebsiteMember.find({
      $or: [{ role: "associate" }, { membershipType: /associate/i }],
    })
      .select("memberId name email mobile role membershipType status joiningDate")
      .sort({ createdAt: -1 })
      .lean(),
    User.find({ $or: [{ isAssociate: true }, { role: "associate" }] })
      .select(
        "name email role isAssociate associateMemberId websiteMember customer branchCode status lastLogin"
      )
      .sort({ name: 1 })
      .lean(),
  ]);

  const memberIds = websiteAssociates
    .map((wm) => String(wm.memberId || "").trim())
    .filter(Boolean);
  const syncedCustomers = memberIds.length
    ? await Customer.find({ membershipId: { $in: memberIds } })
        .select("_id customerCode membershipId user homeBranch")
        .populate("homeBranch", "branchCode")
        .lean()
    : [];

  const customerByMemberId = new Map(
    syncedCustomers.map((c) => [String(c.membershipId).trim().toUpperCase(), c])
  );

  const extraUserIds = syncedCustomers
    .map((c) => c.user)
    .filter((id) => id && !associateUsers.some((u) => String(u._id) === String(id)));

  const extraUsers = extraUserIds.length
    ? await User.find({ _id: { $in: extraUserIds } })
        .select(
          "name email role isAssociate associateMemberId websiteMember customer branchCode status lastLogin"
        )
        .lean()
    : [];

  const allLinkedUsers = [...associateUsers, ...extraUsers];
  const userById = new Map(allLinkedUsers.map((u) => [String(u._id), u]));
  const userByWebsiteId = new Map();
  const userByMemberId = new Map();
  const userByEmail = new Map();

  for (const u of allLinkedUsers) {
    if (u.websiteMember) userByWebsiteId.set(String(u.websiteMember), u);
    if (u.associateMemberId) {
      userByMemberId.set(String(u.associateMemberId).trim().toUpperCase(), u);
    }
    if (u.email) userByEmail.set(u.email.toLowerCase().trim(), u);
  }

  const combined = [];
  const seenUserIds = new Set();

  for (const wm of websiteAssociates) {
    const mId = String(wm.memberId || "").trim().toUpperCase();
    const email = String(wm.email || "").toLowerCase().trim();
    const syncedCust = mId ? customerByMemberId.get(mId) || null : null;
    const linkedUser =
      (syncedCust?.user && userById.get(String(syncedCust.user))) ||
      userByWebsiteId.get(String(wm._id)) ||
      (mId ? userByMemberId.get(mId) : null) ||
      (email ? userByEmail.get(email) : null) ||
      null;

    if (linkedUser) seenUserIds.add(String(linkedUser._id));

    const collectionAccessEnabled = Boolean(
      linkedUser && (linkedUser.isAssociate || linkedUser.role === "associate")
    );

    combined.push({
      key: mId || String(wm._id),
      websiteMemberId: String(wm._id),
      customerId: syncedCust ? String(syncedCust._id) : null,
      customerCode: syncedCust?.customerCode || "",
      userId: linkedUser ? String(linkedUser._id) : null,
      memberId: mId,
      name: wm.name || linkedUser?.name || "Associate Member",
      email: linkedUser?.email || email,
      mobile: wm.mobile || "",
      membershipType: wm.membershipType || "Associate Member",
      websiteStatus: wm.status || "active",
      isSyncedToCbs: Boolean(syncedCust),
      hasPortalLogin: Boolean(linkedUser),
      collectionAccessEnabled,
      cbsLoginStatus: linkedUser?.status || null,
      branchCode: linkedUser?.branchCode || syncedCust?.homeBranch?.branchCode || "",
      lastLogin: linkedUser?.lastLogin || null,
    });
  }

  for (const u of associateUsers) {
    if (seenUserIds.has(String(u._id))) continue;
    combined.push({
      key: u.associateMemberId || String(u._id),
      websiteMemberId: u.websiteMember ? String(u.websiteMember) : null,
      customerId: u.customer ? String(u.customer) : null,
      customerCode: "",
      userId: String(u._id),
      memberId: u.associateMemberId || "",
      name: u.name,
      email: u.email,
      mobile: "",
      membershipType: "Associate Member",
      websiteStatus: "active",
      isSyncedToCbs: Boolean(u.customer),
      hasPortalLogin: true,
      collectionAccessEnabled: Boolean(u.isAssociate || u.role === "associate"),
      cbsLoginStatus: u.status,
      branchCode: u.branchCode || "",
      lastLogin: u.lastLogin || null,
    });
  }

  return combined;
};

export const toggleAssociateCollectionAccess = async ({ body, user }) => {
  if (!["super_admin", "branch_manager"].includes(user.role)) {
    throw new LedgerError(
      "Only Super Admin or Branch Manager can manage associate collection access.",
      403
    );
  }

  const { websiteMemberId, userId, associateMemberId, enabled = true } = body || {};

  let wm = null;
  if (websiteMemberId && mongoose.Types.ObjectId.isValid(websiteMemberId)) {
    wm = await WebsiteMember.findById(websiteMemberId).lean();
  }

  const resolvedMemberId = String(associateMemberId || wm?.memberId || "")
    .trim()
    .toUpperCase();

  let targetUser = null;
  if (userId && mongoose.Types.ObjectId.isValid(userId)) {
    targetUser = await User.findById(userId);
  }
  if (!targetUser && resolvedMemberId) {
    const cust = await Customer.findOne({ membershipId: resolvedMemberId })
      .select("user")
      .lean();
    if (cust?.user) targetUser = await User.findById(cust.user);
  }
  if (!targetUser && wm?.email) {
    targetUser = await User.findOne({ email: wm.email.toLowerCase().trim() });
  }

  if (!targetUser) {
    throw new LedgerError(
      "This Associate Member does not have a NetBanking login yet. Sync them in the Members page first to generate their single portal login.",
      400
    );
  }

  if (!["customer", "associate"].includes(targetUser.role)) {
    throw new LedgerError(
      `User ${targetUser.email} is a ${targetUser.role} staff account and cannot be modified here.`,
      409
    );
  }

  if (targetUser.customer) {
    targetUser.role = "customer";
  }
  targetUser.isAssociate = Boolean(enabled);
  if (resolvedMemberId) targetUser.associateMemberId = resolvedMemberId;
  if (wm?._id) targetUser.websiteMember = wm._id;
  await targetUser.save();

  return {
    message: targetUser.isAssociate
      ? `Daily Collection access enabled on ${targetUser.name}'s NetBanking login.`
      : `Daily Collection access disabled for ${targetUser.name}.`,
    data: {
      userId: targetUser._id,
      email: targetUser.email,
      isAssociate: targetUser.isAssociate,
    },
  };
};

export const lookupCustomerTargets = async ({ customerId, search = "", user }) => {
  if (!customerId) {
    const filter = { status: "active" };
    if (!canBypassBranchScope(user)) {
      const userBranch = await resolveUserBranch(user);
      if (userBranch) {
        filter.homeBranch = userBranch._id;
      } else if ((user.isAssociate || user.role === "associate") && user.customer) {
        const selfCust = await Customer.findById(user.customer)
          .select("homeBranch")
          .lean();
        if (selfCust?.homeBranch) filter.homeBranch = selfCust.homeBranch;
      }
    }

    const trimmed = String(search || "").trim();
    if (trimmed) {
      const rx = new RegExp(escapeRegex(trimmed), "i");
      filter.$or = [
        { fullName: rx },
        { customerCode: rx },
        { phone: rx },
        { membershipId: rx },
      ];
    }

    const customers = await Customer.find(filter)
      .select("customerCode fullName phone membershipId homeBranch")
      .populate("homeBranch", "branchCode branchName")
      .sort({ fullName: 1 })
      .limit(20)
      .lean();

    return { customers };
  }

  assertValidObjectId(customerId, "Invalid customer ID");

  await ensureDefaultTermDepositProducts(user._id);

  const [customer, accounts, rds, loans, tdProducts, defaultSavings] = await Promise.all([
    Customer.findById(customerId)
      .select("customerCode fullName phone homeBranch status")
      .populate("homeBranch", "branchCode branchName")
      .lean(),
    Account.find({
      customer: customerId,
      accountType: "savings",
      status: "active",
    })
      .populate("savingsProduct", "productCode productName agentCommissionPercent")
      .select("accountNumber accountType savingsProduct")
      .lean(),
    RecurringDeposit.find({ customer: customerId, status: "active" })
      .select("rdNumber account monthlyInstallmentPaise tenureMonths interestRate installments")
      .lean(),
    Loan.find({ customer: customerId, status: "disbursed" })
      .populate("loanProduct", "productCode productName agentCommissionPercent")
      .select(
        "loanNumber loanType loanProduct repaymentFrequency latePenaltyRatePerMonth emiPaise emiSchedule outstandingPrincipalPaise"
      )
      .lean(),
    TermDepositProduct.find({ depositType: "rd", status: "active" })
      .select("productCode tenureMonths agentCommissionPercent")
      .lean(),
    SavingsProduct.findOne({ isDefault: true })
      .select("agentCommissionPercent")
      .lean(),
  ]);

  if (!customer) {
    throw new LedgerError("Customer not found", 404);
  }

  const rdSchemeByTenure = new Map(tdProducts.map((t) => [t.tenureMonths, t]));
  const now = new Date();

  const rdTargets = rds
    .map((rd) => {
      const nextInst = (rd.installments || []).find((i) => i.status !== "paid");
      if (!nextInst) return null;
      const scheme = rdSchemeByTenure.get(rd.tenureMonths);
      return {
        _id: rd._id,
        rdNumber: rd.rdNumber,
        accountId: rd.account,
        tenureMonths: rd.tenureMonths,
        nextInstallmentNumber: nextInst.installmentNumber,
        dueDate: nextInst.dueDate,
        amountPaise: nextInst.amountPaise,
        amount: paiseToRupees(nextInst.amountPaise),
        commissionPercent: Number(scheme?.agentCommissionPercent || 0),
      };
    })
    .filter(Boolean);

  const loanTargets = loans
    .map((loan) => {
      const nextInst = (loan.emiSchedule || []).find((i) => i.status !== "paid");
      if (!nextInst) return null;
      let penaltyPaise = nextInst.penaltyPaise || 0;
      if (penaltyPaise === 0 && new Date(nextInst.dueDate) < now) {
        penaltyPaise = calculateLatePenaltyPaise({
          overdueAmountPaise: nextInst.emiPaise,
          dueDate: nextInst.dueDate,
          asOfDate: now,
          penaltyRatePercentPerMonth: loan.latePenaltyRatePerMonth,
        });
      }
      const totalDuePaise =
        penaltyPaise + nextInst.interestPaise + nextInst.principalPaise;

      return {
        _id: loan._id,
        loanNumber: loan.loanNumber,
        loanType: loan.loanType,
        repaymentFrequency: loan.repaymentFrequency,
        nextInstallmentNumber: nextInst.installmentNumber,
        dueDate: nextInst.dueDate,
        emiPaise: nextInst.emiPaise,
        penaltyPaise,
        totalDuePaise,
        totalDue: paiseToRupees(totalDuePaise),
        outstandingPrincipal: paiseToRupees(loan.outstandingPrincipalPaise || 0),
        commissionPercent: Number(loan.loanProduct?.agentCommissionPercent || 0),
      };
    })
    .filter(Boolean);

  return {
    customer,
    savingsAccounts: accounts.map((a) => ({
      _id: a._id,
      accountNumber: a.accountNumber,
      productName: a.savingsProduct?.productName || "Savings",
      commissionPercent: Number(
        a.savingsProduct?.agentCommissionPercent ??
          defaultSavings?.agentCommissionPercent ??
          0
      ),
    })),
    recurringDeposits: rdTargets,
    loans: loanTargets,
  };
};
