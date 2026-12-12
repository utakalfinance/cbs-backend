import mongoose from "mongoose";
import Account from "../models/Account.js";
import Beneficiary from "../models/Beneficiary.js";
import Customer from "../models/Customer.js";
import FixedDeposit from "../models/FixedDeposit.js";
import LedgerEntry from "../models/LedgerEntry.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import Transfer from "../models/Transfer.js";
import {
  getAccountBalanceBreakdownPaise,
  getAccountBalanceBreakdownsBatch,
  getAccountBalancesPaise,
} from "../services/ledger.service.js";
import { paiseToRupees } from "../utils/money.js";
import { createTransfer } from "./transfer.controller.js";

const getOwnedCustomerId = (req) => {
  if (!["customer", "associate"].includes(req.user?.role) || !req.user?.customer) {
    return null;
  }
  return req.user.customer;
};

export const getPortalOverview = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    if (!customerId) {
      return res.status(403).json({
        success: false,
        message: "Customer portal access required",
      });
    }

    const [customer, accounts, activeFds, activeRds, activeLoans] =
      await Promise.all([
        Customer.findById(customerId)
          .select(
            "customerCode fullName fatherOrSpouseName dateOfBirth gender phone email address occupation kycStatus kycVerifiedAt aadhaarMasked panMasked homeBranch status portalEnabled membershipId membershipStatus membershipFeeAmount membershipPaidAt membershipSource"
          )
          .populate("homeBranch", "branchCode branchName ifscCode city state")
          .lean(),
        Account.find({ customer: customerId })
          .populate(
            "savingsProduct",
            "productCode productName schemeCategory minimumBalancePaise interestRate dailyWithdrawalLimitPaise dailyTransferLimitPaise portalEligible"
          )
          .populate("branch", "branchCode branchName ifscCode")
          .sort({ createdAt: -1 })
          .lean(),
        FixedDeposit.find({ customer: customerId, status: "active" })
          .select("principalPaise maturityAmountPaise")
          .lean(),
        RecurringDeposit.find({ customer: customerId, status: "active" })
          .select("monthlyInstallmentPaise installments")
          .lean(),
        Loan.find({
          customer: customerId,
          status: { $in: ["applied", "approved", "disbursed"] },
        })
          .select("status outstandingPrincipalPaise emiPaise")
          .lean(),
      ]);

    if (!customer) {
      return res
        .status(404)
        .json({ success: false, message: "Customer profile not found" });
    }

    const accountIds = accounts.map((a) => a._id);
    const [balancesMap, breakdownsMap] = await Promise.all([
      getAccountBalancesPaise(accountIds),
      getAccountBalanceBreakdownsBatch(accounts),
    ]);

    let operativeBalancePaise = 0;
    let operativeAccountCount = 0;
    let totalRdAccountBalancePaise = 0;

    const ACCOUNT_SORT_ORDER = {
      savings: 0,
      current: 1,
      fixed_deposit: 2,
      recurring_deposit: 3,
    };

    const enrichedAccounts = accounts
      .map((acc) => {
        const balPaise = balancesMap.get(String(acc._id)) || 0;
        const breakdown = breakdownsMap.get(String(acc._id));
        const availablePaise = breakdown?.availableBalancePaise ?? balPaise;
        const withdrawablePaise = breakdown?.withdrawableBalancePaise ?? balPaise;
        const minBalPaise = breakdown?.minimumBalancePaise ?? 0;

        if (["savings", "current"].includes(acc.accountType)) {
          operativeBalancePaise += balPaise;
          operativeAccountCount += 1;
        } else if (acc.accountType === "recurring_deposit") {
          totalRdAccountBalancePaise += balPaise;
        }
        return {
          ...acc,
          balancePaise: balPaise,
          balance: paiseToRupees(balPaise),
          availableBalancePaise: availablePaise,
          availableBalance: paiseToRupees(availablePaise),
          withdrawableBalancePaise: withdrawablePaise,
          withdrawableBalance: paiseToRupees(withdrawablePaise),
          minimumBalancePaise: minBalPaise,
          minimumBalance: paiseToRupees(minBalPaise),
        };
      })
      .sort((a, b) => {
        const typeDiff =
          (ACCOUNT_SORT_ORDER[a.accountType] ?? 9) -
          (ACCOUNT_SORT_ORDER[b.accountType] ?? 9);
        if (typeDiff !== 0) return typeDiff;
        if (a.status === "active" && b.status !== "active") return -1;
        if (b.status === "active" && a.status !== "active") return 1;
        return (b.balancePaise || 0) - (a.balancePaise || 0);
      });

    const [recentTransfers, recentLedgerEntries] = accountIds.length
      ? await Promise.all([
          Transfer.find({
            $or: [
              { fromAccount: { $in: accountIds } },
              { toAccount: { $in: accountIds } },
            ],
          })
            .populate("fromAccount", "accountNumber")
            .populate("toAccount", "accountNumber")
            .populate(
              "beneficiary",
              "beneficiaryName transferChannel accountNumber upiId"
            )
            .sort({ createdAt: -1 })
            .limit(8)
            .lean(),
          LedgerEntry.find({ account: { $in: accountIds } })
            .populate("account", "accountNumber accountType")
            .populate(
              "transaction",
              "referenceNumber transactionType description status approvedAt"
            )
            .sort({ postedAt: -1, _id: -1 })
            .limit(8)
            .lean(),
        ])
      : [[], []];

    const recentTransactions = recentLedgerEntries.map((entry) => ({
      ...entry,
      amount: paiseToRupees(entry.amountPaise || 0),
    }));

    const totalFdPrincipalPaise = activeFds.reduce(
      (sum, fd) => sum + (fd.principalPaise || 0),
      0
    );
    const totalTermDepositPaise =
      totalFdPrincipalPaise + totalRdAccountBalancePaise;
    const totalLoanOutstandingPaise = activeLoans.reduce(
      (sum, loan) =>
        loan.status === "disbursed"
          ? sum + (loan.outstandingPrincipalPaise || 0)
          : sum,
      0
    );

    return res.status(200).json({
      success: true,
      data: {
        customer,
        accounts: enrichedAccounts,
        summary: {
          totalAccounts: enrichedAccounts.length,
          operativeAccountCount,
          totalBalancePaise: operativeBalancePaise,
          totalBalance: paiseToRupees(operativeBalancePaise),
          activeFdCount: activeFds.length,
          totalFdPrincipalPaise,
          totalFdPrincipal: paiseToRupees(totalFdPrincipalPaise),
          activeRdCount: activeRds.length,
          totalRdDepositedPaise: totalRdAccountBalancePaise,
          totalRdDeposited: paiseToRupees(totalRdAccountBalancePaise),
          totalTermDepositPaise,
          totalTermDeposit: paiseToRupees(totalTermDepositPaise),
          activeLoanCount: activeLoans.length,
          totalLoanOutstandingPaise,
          totalLoanOutstanding: paiseToRupees(totalLoanOutstandingPaise),
        },
        recentTransfers,
        recentTransactions,
        security: {
          lastLogin: req.user?.lastLogin || null,
          email: req.user?.email || customer.email || "",
        },
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load customer portal overview",
    });
  }
};

export const getPortalAccountStatement = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const { accountId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(accountId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid account ID" });
    }

    const account = await Account.findById(accountId)
      .populate("branch", "branchCode branchName ifscCode")
      .populate("savingsProduct", "productName minimumBalancePaise")
      .lean();
    if (!account) {
      return res
        .status(404)
        .json({ success: false, message: "Account not found" });
    }

    if (String(account.customer) !== String(customerId)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: account does not belong to your profile",
      });
    }

    const [breakdown, entries] = await Promise.all([
      getAccountBalanceBreakdownPaise(account),
      LedgerEntry.find({ account: account._id })
        .populate(
          "transaction",
          "referenceNumber transactionType description status approvedAt"
        )
        .sort({ postedAt: -1, _id: -1 })
        .limit(200)
        .lean(),
    ]);

    const balancePaise = breakdown.ledgerBalancePaise;
    let runningCursorPaise = balancePaise;
    const entriesWithRunning = entries.map((e) => {
      const entryRunningPaise = runningCursorPaise;
      const amt = e.amountPaise || 0;
      runningCursorPaise -= e.entryType === "credit" ? amt : -amt;
      return {
        ...e,
        amount: paiseToRupees(amt),
        runningBalancePaise: entryRunningPaise,
        runningBalance: paiseToRupees(entryRunningPaise),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        account: {
          ...account,
          balancePaise,
          balance: paiseToRupees(balancePaise),
          availableBalancePaise: breakdown.availableBalancePaise,
          availableBalance: paiseToRupees(breakdown.availableBalancePaise),
          withdrawableBalancePaise: breakdown.withdrawableBalancePaise,
          withdrawableBalance: paiseToRupees(breakdown.withdrawableBalancePaise),
        },
        entries: entriesWithRunning,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load account statement",
    });
  }
};

export const getPortalTermDeposits = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const [fixedDeposits, recurringDeposits] = await Promise.all([
      FixedDeposit.find({ customer: customerId })
        .populate("account", "accountNumber")
        .sort({ openedAt: -1 })
        .lean(),
      RecurringDeposit.find({ customer: customerId })
        .populate("account", "accountNumber")
        .sort({ openedAt: -1 })
        .lean(),
    ]);

    return res.status(200).json({
      success: true,
      data: { fixedDeposits, recurringDeposits },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load term deposits",
    });
  }
};

export const getPortalLoans = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const loans = await Loan.find({ customer: customerId })
      .populate("loanProduct", "productName productCode")
      .populate("disbursementAccount", "accountNumber")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({ success: true, data: loans });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load customer loans",
    });
  }
};

export const getPortalBeneficiaries = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const beneficiaries = await Beneficiary.find({ customer: customerId })
      .populate("internalAccount", "accountNumber accountType status")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({ success: true, data: beneficiaries });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load beneficiaries",
    });
  }
};

export const createPortalBeneficiary = async (req, res) => {
  try {
    if (req.user?.mustChangePassword) {
      return res.status(403).json({
        success: false,
        message: "You must change your temporary password before managing beneficiaries.",
      });
    }
    const customerId = getOwnedCustomerId(req);
    const {
      beneficiaryName,
      nickname = "",
      transferChannel,
      accountNumber = "",
      ifscCode = "",
      bankName = "",
      upiId = "",
    } = req.body;

    if (!beneficiaryName?.trim() || !transferChannel) {
      return res.status(400).json({
        success: false,
        message: "Beneficiary name and transfer channel are required",
      });
    }

    let internalAccountId = null;
    let resolvedAccountNumber = accountNumber.trim();
    let resolvedBankName = bankName.trim();

    if (transferChannel === "internal") {
      if (!resolvedAccountNumber) {
        return res.status(400).json({
          success: false,
          message: "Internal bank account number is required",
        });
      }

      const targetAcc = await Account.findOne({
        accountNumber: resolvedAccountNumber.toUpperCase(),
        status: "active",
      });
      if (!targetAcc) {
        return res.status(404).json({
          success: false,
          message: "Active internal bank account not found",
        });
      }

      internalAccountId = targetAcc._id;
      resolvedAccountNumber = targetAcc.accountNumber;
      resolvedBankName = resolvedBankName || "Utkal Finance Nidhi Bank";
    }

    const beneficiary = await Beneficiary.create({
      customer: customerId,
      beneficiaryName: beneficiaryName.trim(),
      nickname: nickname.trim(),
      transferChannel,
      internalAccount: internalAccountId,
      accountNumber: resolvedAccountNumber,
      ifscCode: ifscCode.trim().toUpperCase(),
      bankName: resolvedBankName,
      upiId: upiId.trim().toLowerCase(),
      createdBy: req.user._id,
    });

    const populated = await Beneficiary.findById(beneficiary._id).populate(
      "internalAccount",
      "accountNumber accountType status"
    );

    return res.status(201).json({
      success: true,
      message: "Beneficiary added successfully",
      data: populated,
    });
  } catch (error) {
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors)[0]?.message || "Validation error",
      });
    }
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to add beneficiary",
    });
  }
};

export const togglePortalBeneficiaryStatus = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid beneficiary ID" });
    }

    const beneficiary = await Beneficiary.findById(id);
    if (!beneficiary) {
      return res
        .status(404)
        .json({ success: false, message: "Beneficiary not found" });
    }

    if (String(beneficiary.customer) !== String(customerId)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: beneficiary does not belong to your profile",
      });
    }

    beneficiary.status =
      beneficiary.status === "active" ? "inactive" : "active";
    beneficiary.updatedBy = req.user._id;
    await beneficiary.save();

    return res.status(200).json({
      success: true,
      message: `Beneficiary marked ${beneficiary.status}`,
      data: beneficiary,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to update beneficiary",
    });
  }
};

export const getPortalTransfers = async (req, res) => {
  try {
    const customerId = getOwnedCustomerId(req);
    const ownedAccounts = await Account.find({ customer: customerId })
      .select("_id")
      .lean();
    const accountIds = ownedAccounts.map((a) => a._id);

    const transfers = accountIds.length
      ? await Transfer.find({
          $or: [
            { fromAccount: { $in: accountIds } },
            { toAccount: { $in: accountIds } },
          ],
        })
          .populate("fromAccount", "accountNumber accountType")
          .populate("toAccount", "accountNumber accountType")
          .populate(
            "beneficiary",
            "beneficiaryName transferChannel accountNumber upiId"
          )
          .sort({ createdAt: -1 })
          .limit(50)
          .lean()
      : [];

    return res.status(200).json({ success: true, data: transfers });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load transfers",
    });
  }
};

export const createPortalTransfer = async (req, res) => {
  try {
    if (req.user?.mustChangePassword) {
      return res.status(403).json({
        success: false,
        message: "You must change your temporary password before initiating transfers.",
      });
    }
    const customerId = getOwnedCustomerId(req);
    const { fromAccountId, beneficiaryId, toAccountNumber, paymentRail = "internal" } =
      req.body;

    if (!fromAccountId || !mongoose.Types.ObjectId.isValid(fromAccountId)) {
      return res.status(400).json({
        success: false,
        message: "Valid source account ID is required",
      });
    }

    const fromAccount = await Account.findById(fromAccountId)
      .populate("savingsProduct", "productName portalEligible")
      .lean();
    if (!fromAccount) {
      return res
        .status(404)
        .json({ success: false, message: "Source account not found" });
    }

    if (String(fromAccount.customer) !== String(customerId)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: source account does not belong to your profile",
      });
    }

    if (!["savings", "current"].includes(fromAccount.accountType)) {
      return res.status(400).json({
        success: false,
        message:
          "Transfers can only be initiated from an active Savings or Current account.",
      });
    }

    if (
      fromAccount.savingsProduct &&
      fromAccount.savingsProduct.portalEligible === false
    ) {
      return res.status(403).json({
        success: false,
        message: `Online portal transfers are disabled for the ${fromAccount.savingsProduct.productName} scheme.`,
      });
    }

    if (beneficiaryId) {
      if (!mongoose.Types.ObjectId.isValid(beneficiaryId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid beneficiary ID" });
      }
      const ben = await Beneficiary.findById(beneficiaryId).lean();
      if (!ben) {
        return res
          .status(404)
          .json({ success: false, message: "Beneficiary not found" });
      }
      if (String(ben.customer) !== String(customerId)) {
        return res.status(403).json({
          success: false,
          message: "Access denied: beneficiary does not belong to your profile",
        });
      }
    }

    if (
      paymentRail === "internal" &&
      !req.body.toAccountId &&
      !beneficiaryId &&
      toAccountNumber?.trim()
    ) {
      const destAcc = await Account.findOne({
        accountNumber: toAccountNumber.trim().toUpperCase(),
      }).lean();
      if (!destAcc) {
        return res.status(404).json({
          success: false,
          message: "Destination account number not found",
        });
      }
      req.body.toAccountId = String(destAcc._id);
    }

    return createTransfer(req, res);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to submit transfer request",
    });
  }
};
