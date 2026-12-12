import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../models/Account.js";
import AssociateCommission from "../models/AssociateCommission.js";
import Customer from "../models/Customer.js";
import DailyCollectionBatch from "../models/DailyCollectionBatch.js";
import GLAccount from "../models/GLAccount.js";
import Loan from "../models/Loan.js";
import LoanProduct from "../models/LoanProduct.js";
import LoanRepayment from "../models/LoanRepayment.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import SavingsProduct from "../models/SavingsProduct.js";
import TermDepositProduct from "../models/TermDepositProduct.js";
import Transaction from "../models/Transaction.js";
import User from "../models/user.model.js";
import WebsiteMember from "../models/WebsiteMember.js";
import { ensureDefaultTermDepositProducts } from "./termDepositProduct.controller.js";
import {
  canBypassBranchScope,
  getEffectiveSystemLimits,
  resolveUserBranch,
} from "../services/branchScope.service.js";
import {
  ensureGLAccountsByCodes,
  postJournalEntry,
} from "../services/gl.service.js";
import {
  LedgerError,
  postTransactionToLedger,
} from "../services/ledger.service.js";
import {
  calculateLatePenaltyPaise,
  classifyLoanDpdAndAsset,
} from "../services/loanCalc.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

const buildRef = (prefix) => {
  const ts = Date.now().toString();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}${ts}${rnd}`;
};

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const BATCH_POPULATE = [
  { path: "branch", select: "branchCode branchName" },
  { path: "associateUser", select: "name email associateMemberId branchCode" },
  { path: "submittedBy", select: "name role employeeId associateMemberId" },
  { path: "approvedBy", select: "name role employeeId" },
  { path: "rejectedBy", select: "name role employeeId" },
  { path: "entries.customer", select: "customerCode fullName phone" },
  { path: "entries.account", select: "accountNumber accountType" },
  { path: "entries.recurringDeposit", select: "rdNumber monthlyInstallmentPaise" },
  { path: "entries.loan", select: "loanNumber loanType repaymentFrequency" },
];

const handleError = (res, error, fallbackMessage) => {
  if (error instanceof LedgerError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
    });
  }
  console.error(fallbackMessage, error);
  return res.status(500).json({
    success: false,
    message: error?.message || fallbackMessage,
  });
};

// LIST ASSOCIATE MEMBERS (FROM WEBSITE MEMBERS + LINKED SINGLE NETBANKING LOGIN)
export const listAssociates = async (req, res) => {
  try {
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
        branchCode:
          linkedUser?.branchCode || syncedCust?.homeBranch?.branchCode || "",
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

    return res.status(200).json({
      success: true,
      data: combined,
    });
  } catch (error) {
    return handleError(res, error, "Failed to load associate members");
  }
};

// TOGGLE ASSOCIATE COLLECTION ACCESS ON AN EXISTING NETBANKING PORTAL LOGIN (SINGLE LOGIN)
export const toggleAssociateAccess = async (req, res) => {
  try {
    if (!["super_admin", "branch_manager"].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin or Branch Manager can manage associate collection access.",
      });
    }

    const { websiteMemberId, userId, associateMemberId, enabled = true } = req.body || {};

    let wm = null;
    if (websiteMemberId && mongoose.Types.ObjectId.isValid(websiteMemberId)) {
      wm = await WebsiteMember.findById(websiteMemberId).lean();
    }

    const resolvedMemberId = String(
      associateMemberId || wm?.memberId || ""
    )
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
      return res.status(400).json({
        success: false,
        message:
          "This Associate Member does not have a NetBanking login yet. Sync them in the Members page first to generate their single portal login.",
      });
    }

    if (!["customer", "associate"].includes(targetUser.role)) {
      return res.status(409).json({
        success: false,
        message: `User ${targetUser.email} is a ${targetUser.role} staff account and cannot be modified here.`,
      });
    }

    if (targetUser.customer) {
      targetUser.role = "customer";
    }
    targetUser.isAssociate = Boolean(enabled);
    if (resolvedMemberId) targetUser.associateMemberId = resolvedMemberId;
    if (wm?._id) targetUser.websiteMember = wm._id;
    await targetUser.save();

    return res.status(200).json({
      success: true,
      message: targetUser.isAssociate
        ? `Daily Collection access enabled on ${targetUser.name}'s NetBanking login.`
        : `Daily Collection access disabled for ${targetUser.name}.`,
      data: {
        userId: targetUser._id,
        email: targetUser.email,
        isAssociate: targetUser.isAssociate,
      },
    });
  } catch (error) {
    return handleError(res, error, "Failed to update associate collection access");
  }
};

// LOOKUP CUSTOMER + COLLECTION TARGETS (SAVINGS / RD / LOAN EMI)
export const lookupCollectionTargets = async (req, res) => {
  try {
    const { customerId, search = "" } = req.query;

    if (!customerId) {
      const filter = { status: "active" };
      if (!canBypassBranchScope(req.user)) {
        const userBranch = await resolveUserBranch(req.user);
        if (userBranch) {
          filter.homeBranch = userBranch._id;
        } else if ((req.user.isAssociate || req.user.role === "associate") && req.user.customer) {
          const selfCust = await Customer.findById(req.user.customer)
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

      return res.status(200).json({
        success: true,
        data: { customers },
      });
    }

    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({ success: false, message: "Invalid customer ID" });
    }

    await ensureDefaultTermDepositProducts(req.user._id);

    const [customer, accounts, rds, loans, tdProducts] = await Promise.all([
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
      RecurringDeposit.find({
        customer: customerId,
        status: "active",
      })
        .select("rdNumber account monthlyInstallmentPaise tenureMonths interestRate installments")
        .lean(),
      Loan.find({
        customer: customerId,
        status: "disbursed",
      })
        .populate("loanProduct", "productCode productName agentCommissionPercent")
        .select(
          "loanNumber loanType loanProduct repaymentFrequency latePenaltyRatePerMonth emiPaise emiSchedule outstandingPrincipalPaise"
        )
        .lean(),
      TermDepositProduct.find({ depositType: "rd", status: "active" })
        .select("productCode tenureMonths agentCommissionPercent")
        .lean(),
    ]);

    if (!customer) {
      return res.status(404).json({ success: false, message: "Customer not found" });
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

    return res.status(200).json({
      success: true,
      data: {
        customer,
        savingsAccounts: accounts.map((a) => ({
          _id: a._id,
          accountNumber: a.accountNumber,
          productName: a.savingsProduct?.productName || "Savings",
          commissionPercent: Number(a.savingsProduct?.agentCommissionPercent || 0),
        })),
        recurringDeposits: rdTargets,
        loans: loanTargets,
      },
    });
  } catch (error) {
    return handleError(res, error, "Failed to load customer collection targets");
  }
};

// SUBMIT DAILY COLLECTION BATCH (ASSOCIATE SELF OR STAFF ON BEHALF)
export const createCollectionBatch = async (req, res) => {
  try {
    const {
      collectionDate,
      associateUserId,
      associateMemberId,
      associateName,
      associateMobile,
      entries,
      notes = "",
    } = req.body || {};

    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Batch must include between 1 and 100 collection entries.",
      });
    }

    const isAssociateUser = Boolean(
      req.user.isAssociate || req.user.role === "associate"
    );
    let resolvedAssocUser = isAssociateUser ? req.user : null;

    if (
      !isAssociateUser &&
      associateUserId &&
      mongoose.Types.ObjectId.isValid(associateUserId)
    ) {
      resolvedAssocUser = await User.findOne({
        _id: associateUserId,
        $or: [{ isAssociate: true }, { role: "associate" }],
      }).lean();
    }

    const resolvedAssocName = String(
      isAssociateUser
        ? req.user.name
        : resolvedAssocUser?.name || associateName || ""
    ).trim();

    const resolvedAssocMemberId = String(
      isAssociateUser
        ? req.user.associateMemberId || ""
        : resolvedAssocUser?.associateMemberId || associateMemberId || ""
    )
      .trim()
      .toUpperCase();

    if (!resolvedAssocName) {
      return res.status(400).json({
        success: false,
        message: "Associate name or Associate Member selection is required.",
      });
    }

    await ensureDefaultTermDepositProducts(req.user._id);
    const [rdProducts, defaultSavings] = await Promise.all([
      TermDepositProduct.find({ depositType: "rd", status: "active" }).lean(),
      SavingsProduct.findOne({ isDefault: true }).lean(),
    ]);
    const rdSchemeByTenure = new Map(rdProducts.map((t) => [t.tenureMonths, t]));

    const userBranch = await resolveUserBranch(
      resolvedAssocUser || req.user
    );
    let batchBranchId = userBranch?._id || null;

    const preparedEntries = [];
    let totalAmountPaise = 0;
    let totalCommissionPaise = 0;

    for (let i = 0; i < entries.length; i += 1) {
      const raw = entries[i] || {};
      const entryType = raw.entryType;
      if (!["savings_deposit", "rd_installment", "loan_emi"].includes(entryType)) {
        return res.status(400).json({
          success: false,
          message: `Line ${i + 1}: Invalid collection entryType.`,
        });
      }

      let amountPaise;
      try {
        amountPaise = rupeesToPaise(raw.amount);
      } catch (err) {
        return res.status(400).json({
          success: false,
          message: `Line ${i + 1}: ${err.message}`,
        });
      }

      if (!raw.customerId || !mongoose.Types.ObjectId.isValid(raw.customerId)) {
        return res.status(400).json({
          success: false,
          message: `Line ${i + 1}: Valid customer is required.`,
        });
      }

      const customer = await Customer.findOne({
        _id: raw.customerId,
        status: "active",
      })
        .select("_id homeBranch")
        .lean();

      if (!customer) {
        return res.status(404).json({
          success: false,
          message: `Line ${i + 1}: Active customer not found.`,
        });
      }

      if (!batchBranchId && customer.homeBranch) {
        batchBranchId = customer.homeBranch;
      }

      let commissionPercent = 0;
      let targetRef = "";
      let accountId = null;
      let rdId = null;
      let rdInstallmentNumber = null;
      let loanId = null;
      let loanInstallmentNumber = null;

      if (entryType === "savings_deposit") {
        if (!raw.accountId || !mongoose.Types.ObjectId.isValid(raw.accountId)) {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: Savings account is required.`,
          });
        }
        const account = await Account.findOne({
          _id: raw.accountId,
          customer: customer._id,
          accountType: "savings",
          status: "active",
        })
          .populate("savingsProduct", "agentCommissionPercent")
          .lean();

        if (!account) {
          return res.status(404).json({
            success: false,
            message: `Line ${i + 1}: Active savings account not found for customer.`,
          });
        }
        accountId = account._id;
        targetRef = account.accountNumber;
        commissionPercent = Number(
          account.savingsProduct?.agentCommissionPercent ??
            defaultSavings?.agentCommissionPercent ??
            0
        );
      } else if (entryType === "rd_installment") {
        if (!raw.recurringDepositId || !mongoose.Types.ObjectId.isValid(raw.recurringDepositId)) {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: Recurring Deposit is required.`,
          });
        }
        const rd = await RecurringDeposit.findOne({
          _id: raw.recurringDepositId,
          customer: customer._id,
          status: "active",
        }).lean();

        if (!rd) {
          return res.status(404).json({
            success: false,
            message: `Line ${i + 1}: Active Recurring Deposit not found.`,
          });
        }
        const inst = raw.rdInstallmentNumber
          ? rd.installments.find(
              (x) => x.installmentNumber === Number(raw.rdInstallmentNumber)
            )
          : rd.installments.find((x) => x.status !== "paid");

        if (!inst || inst.status === "paid") {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: No unpaid RD installment found for ${rd.rdNumber}.`,
          });
        }
        if (amountPaise !== inst.amountPaise) {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: RD installment #${inst.installmentNumber} requires exact amount ₹${paiseToRupees(inst.amountPaise).toFixed(2)}.`,
          });
        }
        rdId = rd._id;
        rdInstallmentNumber = inst.installmentNumber;
        accountId = rd.account;
        targetRef = `${rd.rdNumber} (#${inst.installmentNumber})`;
        const scheme = rdSchemeByTenure.get(rd.tenureMonths);
        commissionPercent = Number(scheme?.agentCommissionPercent || 0);
      } else if (entryType === "loan_emi") {
        if (!raw.loanId || !mongoose.Types.ObjectId.isValid(raw.loanId)) {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: Disbursed Loan is required.`,
          });
        }
        const loan = await Loan.findOne({
          _id: raw.loanId,
          customer: customer._id,
          status: "disbursed",
        })
          .populate("loanProduct", "agentCommissionPercent")
          .lean();

        if (!loan) {
          return res.status(404).json({
            success: false,
            message: `Line ${i + 1}: Active disbursed loan not found.`,
          });
        }
        const inst = raw.loanInstallmentNumber
          ? loan.emiSchedule.find(
              (x) => x.installmentNumber === Number(raw.loanInstallmentNumber)
            )
          : loan.emiSchedule.find((x) => x.status !== "paid");

        if (!inst || inst.status === "paid") {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: No unpaid EMI installment found for ${loan.loanNumber}.`,
          });
        }

        const minInstallmentPaise = inst.principalPaise + inst.interestPaise;
        if (amountPaise < minInstallmentPaise) {
          return res.status(400).json({
            success: false,
            message: `Line ${i + 1}: Amount for ${loan.loanNumber} EMI #${inst.installmentNumber} cannot be less than ₹${paiseToRupees(minInstallmentPaise).toFixed(2)}.`,
          });
        }

        loanId = loan._id;
        loanInstallmentNumber = inst.installmentNumber;
        targetRef = `${loan.loanNumber} (EMI #${inst.installmentNumber})`;
        commissionPercent = Number(loan.loanProduct?.agentCommissionPercent || 0);
      }

      const commissionPaise = Math.round(amountPaise * (commissionPercent / 100));
      totalAmountPaise += amountPaise;
      totalCommissionPaise += commissionPaise;

      preparedEntries.push({
        lineNumber: i + 1,
        entryType,
        customer: customer._id,
        account: accountId,
        recurringDeposit: rdId,
        rdInstallmentNumber,
        loan: loanId,
        loanInstallmentNumber,
        targetRef,
        amount: paiseToRupees(amountPaise),
        amountPaise,
        receiptRef: String(raw.receiptRef || "").trim().slice(0, 80),
        remarks: String(raw.remarks || "").trim().slice(0, 250),
        commissionPercent,
        commissionPaise,
        status: "pending",
      });
    }

    const parsedDate = collectionDate ? new Date(collectionDate) : new Date();
    const safeDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const batch = await DailyCollectionBatch.create({
      batchNumber: buildRef("DCB"),
      collectionDate: safeDate,
      branch: batchBranchId,
      associateUser: resolvedAssocUser?._id || null,
      associateMemberId: resolvedAssocMemberId,
      associateName: resolvedAssocName,
      associateMobile: String(associateMobile || "").trim().slice(0, 20),
      entrySource: isAssociateUser ? "associate_self" : "staff_behalf",
      submittedBy: req.user._id,
      entries: preparedEntries,
      totalEntriesCount: preparedEntries.length,
      totalAmount: paiseToRupees(totalAmountPaise),
      totalAmountPaise,
      totalCommissionPaise,
      notes: String(notes || "").trim().slice(0, 400),
      status: "pending_approval",
    });

    const populated = await DailyCollectionBatch.findById(batch._id)
      .populate(BATCH_POPULATE)
      .lean();

    return res.status(201).json({
      success: true,
      message: `Collection batch ${batch.batchNumber} submitted for Cashier/Manager approval.`,
      data: populated,
    });
  } catch (error) {
    return handleError(res, error, "Failed to submit daily collection batch");
  }
};

// LIST DAILY COLLECTION BATCHES
export const getCollectionBatches = async (req, res) => {
  try {
    const { status, search = "", page = 1, limit = 15 } = req.query;
    const filter = {};

    if (req.user.isAssociate || req.user.role === "associate") {
      filter.$or = [
        { associateUser: req.user._id },
        { submittedBy: req.user._id },
        ...(req.user.associateMemberId
          ? [{ associateMemberId: req.user.associateMemberId }]
          : []),
      ];
    } else if (!canBypassBranchScope(req.user)) {
      const userBranch = await resolveUserBranch(req.user);
      if (userBranch) {
        filter.$or = [{ branch: userBranch._id }, { branch: null }];
      }
    }

    if (status) filter.status = status;
    if (String(search).trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), "i");
      const searchCond = {
        $or: [
          { batchNumber: rx },
          { associateName: rx },
          { associateMemberId: rx },
        ],
      };
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, searchCond];
        delete filter.$or;
      } else {
        Object.assign(filter, searchCond);
      }
    }

    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 15));

    const [batches, total, summaryAgg] = await Promise.all([
      DailyCollectionBatch.find(filter)
        .populate(BATCH_POPULATE)
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      DailyCollectionBatch.countDocuments(filter),
      DailyCollectionBatch.aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            amountPaise: { $sum: "$totalAmountPaise" },
            commissionPaise: { $sum: "$totalCommissionPaise" },
          },
        },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      data: batches,
      summary: summaryAgg,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    return handleError(res, error, "Failed to load daily collection batches");
  }
};

// APPROVE & POST COLLECTION BATCH (MAKER-CHECKER ATOMIC SETTLEMENT)
export const approveCollectionBatch = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid batch ID" });
  }

  const { cashHandedOver, approvalRemarks = "" } = req.body || {};
  const session = await mongoose.startSession();

  try {
    let approvedBatchId = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const batch = await DailyCollectionBatch.findById(id).session(session);
      if (!batch) {
        throw new LedgerError("Collection batch not found", 404);
      }
      if (batch.status !== "pending_approval") {
        throw new LedgerError(`Batch is already ${batch.status.replaceAll("_", " ")}`, 409);
      }

      const { makerCheckerMandatory } = await getEffectiveSystemLimits(session);
      const enforceMakerChecker =
        req.user.role !== "super_admin" && makerCheckerMandatory;

      if (
        enforceMakerChecker &&
        batch.submittedBy.toString() === req.user._id.toString()
      ) {
        throw new LedgerError(
          "Maker-Checker: You cannot approve a collection batch you submitted.",
          403
        );
      }

      const cashHandedOverPaise =
        cashHandedOver !== undefined && cashHandedOver !== ""
          ? rupeesToPaise(cashHandedOver)
          : batch.totalAmountPaise;

      if (cashHandedOverPaise !== batch.totalAmountPaise) {
        throw new LedgerError(
          `Physical cash handed over (₹${paiseToRupees(cashHandedOverPaise).toFixed(2)}) must match batch total (₹${paiseToRupees(batch.totalAmountPaise).toFixed(2)}).`,
          400
        );
      }

      const glDocs = await GLAccount.find({
        accountCode: { $in: ["1001", "1003", "4002", "4003"] },
        status: "active",
      }).session(session);
      const glMap = new Map(glDocs.map((g) => [g.accountCode, g._id]));

      let totalAccruedCommissionPaise = 0;

      for (const entry of batch.entries) {
        const assocLabel = `Associate Collection (${batch.associateName}${
          batch.associateMemberId ? ` • ${batch.associateMemberId}` : ""
        }) • ${batch.batchNumber}`;

        if (entry.entryType === "savings_deposit") {
          const account = await Account.findOne({
            _id: entry.account,
            status: "active",
          }).session(session);
          if (!account) {
            throw new LedgerError(
              `Line ${entry.lineNumber}: Savings account ${entry.targetRef} is no longer active.`,
              409
            );
          }

          const [tx] = await Transaction.create(
            [
              {
                referenceNumber: generateTransactionReference(),
                transactionType: "deposit",
                category: "deposit",
                channel: "cash",
                settlementGlCode: "1001",
                counterpartyLabel: `${assocLabel} (GL 1001)`.slice(0, 180),
                valueDate: now,
                fromAccount: null,
                toAccount: account._id,
                amount: entry.amount,
                amountPaise: entry.amountPaise,
                currency: "INR",
                description:
                  entry.remarks ||
                  `Daily savings collection via ${batch.associateName} (${batch.batchNumber})`,
                status: "approved",
                initiatedBy: batch.submittedBy,
                approvedBy: req.user._id,
                approvedAt: now,
                ledgerPosted: true,
                ledgerPostedAt: now,
              },
            ],
            { session }
          );

          await postTransactionToLedger({
            transaction: tx,
            postedBy: req.user._id,
            session,
          });

          entry.status = "posted";
          entry.postedTransaction = tx._id;
          entry.postedReceiptNumber = tx.referenceNumber;
        } else if (entry.entryType === "rd_installment") {
          const rd = await RecurringDeposit.findOne({
            _id: entry.recurringDeposit,
            status: "active",
          }).session(session);
          if (!rd) {
            throw new LedgerError(
              `Line ${entry.lineNumber}: Recurring Deposit ${entry.targetRef} is no longer active.`,
              409
            );
          }
          const inst = rd.installments.find(
            (i) => i.installmentNumber === entry.rdInstallmentNumber
          );
          if (!inst || inst.status === "paid") {
            throw new LedgerError(
              `Line ${entry.lineNumber}: RD installment #${entry.rdInstallmentNumber} is already paid.`,
              409
            );
          }

          const [tx] = await Transaction.create(
            [
              {
                referenceNumber: generateTransactionReference(),
                transactionType: "deposit",
                category: "deposit",
                channel: "cash",
                settlementGlCode: "1001",
                counterpartyLabel: `${assocLabel} (GL 1001)`.slice(0, 180),
                valueDate: now,
                fromAccount: null,
                toAccount: rd.account,
                amount: paiseToRupees(inst.amountPaise),
                amountPaise: inst.amountPaise,
                currency: "INR",
                description: `RD Installment #${inst.installmentNumber} (${rd.rdNumber}) • ${assocLabel}`,
                status: "approved",
                initiatedBy: batch.submittedBy,
                approvedBy: req.user._id,
                approvedAt: now,
                ledgerPosted: true,
                ledgerPostedAt: now,
              },
            ],
            { session }
          );

          await postTransactionToLedger({
            transaction: tx,
            postedBy: req.user._id,
            session,
          });

          const rcpNo = buildRef("RDIR");
          inst.status = "paid";
          inst.paidAt = now;
          inst.paidBy = req.user._id;
          inst.transaction = tx._id;
          inst.receiptNumber = rcpNo;
          await rd.save({ session });

          entry.status = "posted";
          entry.postedTransaction = tx._id;
          entry.postedReceiptNumber = rcpNo;
        } else if (entry.entryType === "loan_emi") {
          const loan = await Loan.findOne({
            _id: entry.loan,
            status: "disbursed",
          }).session(session);
          if (!loan) {
            throw new LedgerError(
              `Line ${entry.lineNumber}: Loan ${entry.targetRef} is no longer disbursed.`,
              409
            );
          }
          const inst = loan.emiSchedule.find(
            (i) => i.installmentNumber === entry.loanInstallmentNumber
          );
          if (!inst || inst.status === "paid") {
            throw new LedgerError(
              `Line ${entry.lineNumber}: EMI #${entry.loanInstallmentNumber} is already paid.`,
              409
            );
          }

          const interestPaidPaise = inst.interestPaise;
          const principalPaidPaise = inst.principalPaise;
          const penaltyPaidPaise = Math.max(
            0,
            entry.amountPaise - (interestPaidPaise + principalPaidPaise)
          );
          const totalDuePaise =
            principalPaidPaise + interestPaidPaise + penaltyPaidPaise;

          let journalDoc = null;
          if (
            glMap.has("1001") &&
            glMap.has("1003") &&
            glMap.has("4002") &&
            glMap.has("4003")
          ) {
            const lines = [
              {
                glAccount: glMap.get("1001"),
                entryType: "debit",
                amountPaise: totalDuePaise,
                description: `EMI #${inst.installmentNumber} collection via ${batch.associateName} (${loan.loanNumber})`,
              },
            ];
            if (principalPaidPaise > 0) {
              lines.push({
                glAccount: glMap.get("1003"),
                entryType: "credit",
                amountPaise: principalPaidPaise,
                description: `Principal repayment (${loan.loanNumber})`,
              });
            }
            if (interestPaidPaise > 0) {
              lines.push({
                glAccount: glMap.get("4002"),
                entryType: "credit",
                amountPaise: interestPaidPaise,
                description: `Loan interest income (${loan.loanNumber})`,
              });
            }
            if (penaltyPaidPaise > 0) {
              lines.push({
                glAccount: glMap.get("4003"),
                entryType: "credit",
                amountPaise: penaltyPaidPaise,
                description: `Late payment penalty (${loan.loanNumber})`,
              });
            }
            journalDoc = await postJournalEntry({
              narration: `Loan EMI #${inst.installmentNumber} associate collection (${loan.loanNumber} • ${batch.batchNumber})`,
              lines,
              postedBy: req.user._id,
              sourceModule: "transaction",
              referenceId: loan._id,
              referenceNumber: loan.loanNumber,
              session,
            });
          }

          inst.penaltyPaise = penaltyPaidPaise;
          inst.paidAmountPaise = totalDuePaise;
          inst.status = "paid";
          inst.paidAt = now;

          loan.outstandingPrincipalPaise = Math.max(
            0,
            loan.outstandingPrincipalPaise - principalPaidPaise
          );
          loan.outstandingPrincipal = paiseToRupees(loan.outstandingPrincipalPaise);
          loan.totalRepaidPaise += totalDuePaise;
          loan.totalPenaltyPaidPaise += penaltyPaidPaise;

          if (loan.outstandingPrincipalPaise === 0) {
            loan.status = "closed";
            loan.closureType = "normal";
            loan.closedAt = now;
            loan.closedBy = req.user._id;
            loan.dpd = 0;
            loan.assetClassification = "standard";
            loan.npaMarkedAt = null;
          } else {
            const dpdInfo = classifyLoanDpdAndAsset({
              emiSchedule: loan.emiSchedule,
              asOfDate: now,
            });
            loan.dpd = dpdInfo.dpd;
            loan.assetClassification = dpdInfo.assetClassification;
            if (!dpdInfo.isNpa) loan.npaMarkedAt = null;
          }
          await loan.save({ session });

          const repayRcp = buildRef("LRCP");
          const [repay] = await LoanRepayment.create(
            [
              {
                receiptNumber: repayRcp,
                loan: loan._id,
                customer: loan.customer,
                installmentNumber: inst.installmentNumber,
                repaymentType: "emi",
                paymentMode: "cash",
                amount: paiseToRupees(totalDuePaise),
                amountPaise: totalDuePaise,
                penaltyPaidPaise,
                interestPaidPaise,
                principalPaidPaise,
                journalEntry: journalDoc?._id || null,
                collectedBy: batch.associateUser || req.user._id,
              },
            ],
            { session }
          );

          entry.status = "posted";
          entry.postedRepayment = repay._id;
          entry.postedReceiptNumber = repayRcp;
        }

        if (entry.commissionPaise > 0) {
          totalAccruedCommissionPaise += entry.commissionPaise;
        }
      }

      let accrualJournal = null;
      if (totalAccruedCommissionPaise > 0) {
        const commGl = await ensureGLAccountsByCodes(
          ["5002", "2006"],
          req.user._id,
          session
        );
        accrualJournal = await postJournalEntry({
          narration: `Associate commission accrual (${batch.associateName} • ${batch.batchNumber})`,
          lines: [
            {
              glAccount: commGl.get("5002"),
              entryType: "debit",
              amountPaise: totalAccruedCommissionPaise,
              description: `Commission expense for ${batch.batchNumber}`,
            },
            {
              glAccount: commGl.get("2006"),
              entryType: "credit",
              amountPaise: totalAccruedCommissionPaise,
              description: `Commission payable to ${batch.associateName}`,
            },
          ],
          postedBy: req.user._id,
          sourceModule: "system",
          referenceId: batch._id,
          referenceNumber: batch.batchNumber,
          session,
        });
      }

      const commDocs = batch.entries
        .filter((e) => e.commissionPaise > 0)
        .map((e) => ({
          commissionNumber: buildRef("COMM"),
          batch: batch._id,
          batchNumber: batch.batchNumber,
          associateUser: batch.associateUser,
          associateMemberId: batch.associateMemberId,
          associateName: batch.associateName,
          branch: batch.branch,
          entryType: e.entryType,
          customer: e.customer,
          sourceRef: e.targetRef,
          collectedAmountPaise: e.amountPaise,
          commissionPercent: e.commissionPercent,
          commissionPaise: e.commissionPaise,
          accrualJournalEntry: accrualJournal?._id || null,
          status: "accrued",
        }));

      if (commDocs.length > 0) {
        await AssociateCommission.insertMany(commDocs, { session });
      }

      batch.status = "approved";
      batch.cashHandedOverPaise = cashHandedOverPaise;
      batch.approvedBy = req.user._id;
      batch.approvedAt = now;
      batch.approvalRemarks = String(approvalRemarks || "").trim().slice(0, 300);
      await batch.save({ session });

      approvedBatchId = batch._id;
    });

    const populated = await DailyCollectionBatch.findById(approvedBatchId)
      .populate(BATCH_POPULATE)
      .lean();

    return res.status(200).json({
      success: true,
      message: `Batch ${populated.batchNumber} verified and posted to customer ledgers.`,
      data: populated,
    });
  } catch (error) {
    return handleError(res, error, "Failed to approve collection batch");
  } finally {
    await session.endSession();
  }
};

// REJECT COLLECTION BATCH
export const rejectCollectionBatch = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason = "" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid batch ID" });
    }
    if (!String(rejectionReason).trim()) {
      return res.status(400).json({
        success: false,
        message: "Rejection reason is required.",
      });
    }

    const batch = await DailyCollectionBatch.findById(id);
    if (!batch) {
      return res.status(404).json({ success: false, message: "Collection batch not found" });
    }
    if (batch.status !== "pending_approval") {
      return res.status(409).json({
        success: false,
        message: `Batch is already ${batch.status.replaceAll("_", " ")}.`,
      });
    }

    batch.status = "rejected";
    batch.rejectedBy = req.user._id;
    batch.rejectedAt = new Date();
    batch.rejectionReason = String(rejectionReason).trim().slice(0, 300);
    for (const e of batch.entries) {
      e.status = "rejected";
    }
    await batch.save();

    const populated = await DailyCollectionBatch.findById(batch._id)
      .populate(BATCH_POPULATE)
      .lean();

    return res.status(200).json({
      success: true,
      message: `Batch ${batch.batchNumber} rejected.`,
      data: populated,
    });
  } catch (error) {
    return handleError(res, error, "Failed to reject collection batch");
  }
};

// LIST ASSOCIATE COMMISSIONS
export const getCommissions = async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};

    if (req.user.isAssociate || req.user.role === "associate") {
      filter.$or = [
        { associateUser: req.user._id },
        ...(req.user.associateMemberId
          ? [{ associateMemberId: req.user.associateMemberId }]
          : []),
      ];
    } else if (!canBypassBranchScope(req.user)) {
      const userBranch = await resolveUserBranch(req.user);
      if (userBranch) {
        filter.$or = [{ branch: userBranch._id }, { branch: null }];
      }
    }

    if (status) filter.status = status;

    const [rows, totalsAgg] = await Promise.all([
      AssociateCommission.find(filter)
        .populate("customer", "customerCode fullName")
        .populate("paidBy", "name employeeId")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      AssociateCommission.aggregate([
        { $match: filter },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            commissionPaise: { $sum: "$commissionPaise" },
            collectedPaise: { $sum: "$collectedAmountPaise" },
          },
        },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      data: rows,
      summary: totalsAgg,
    });
  } catch (error) {
    return handleError(res, error, "Failed to load associate commissions");
  }
};

// PAY OUT ACCRUED COMMISSION
export const payCommission = async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ success: false, message: "Invalid commission ID" });
  }

  const { payoutMode = "cash", payoutReference = "" } = req.body || {};
  if (!["cash", "account_credit"].includes(payoutMode)) {
    return res.status(400).json({ success: false, message: "Invalid payout mode" });
  }

  const session = await mongoose.startSession();
  try {
    let updatedDoc = null;

    await session.withTransaction(async () => {
      const comm = await AssociateCommission.findById(id).session(session);
      if (!comm) {
        throw new LedgerError("Commission record not found", 404);
      }
      if (comm.status !== "accrued") {
        throw new LedgerError(`Commission is already ${comm.status}`, 409);
      }

      const now = new Date();
      const glMap = await ensureGLAccountsByCodes(
        ["2006", "1001"],
        req.user._id,
        session
      );

      const journal = await postJournalEntry({
        narration: `Commission payout to ${comm.associateName} (${comm.commissionNumber})`,
        lines: [
          {
            glAccount: glMap.get("2006"),
            entryType: "debit",
            amountPaise: comm.commissionPaise,
            description: `Settle accrued commission (${comm.commissionNumber})`,
          },
          {
            glAccount: glMap.get("1001"),
            entryType: "credit",
            amountPaise: comm.commissionPaise,
            description: `Cash commission payout to ${comm.associateName}`,
          },
        ],
        postedBy: req.user._id,
        sourceModule: "system",
        referenceId: comm._id,
        referenceNumber: comm.commissionNumber,
        session,
      });

      comm.status = "paid";
      comm.paidBy = req.user._id;
      comm.paidAt = now;
      comm.payoutMode = payoutMode;
      comm.payoutReference =
        String(payoutReference || "").trim() || buildRef("CPAY");
      comm.payoutJournalEntry = journal._id;
      await comm.save({ session });
      updatedDoc = comm;
    });

    return res.status(200).json({
      success: true,
      message: `Commission ${updatedDoc.commissionNumber} marked paid.`,
      data: updatedDoc,
    });
  } catch (error) {
    return handleError(res, error, "Failed to pay commission");
  } finally {
    await session.endSession();
  }
};
