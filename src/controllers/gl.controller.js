import mongoose from "mongoose";
import GLAccount from "../models/GLAccount.js";
import JournalEntry from "../models/JournalEntry.js";
import {
  ensureDefaultChartOfAccounts,
  getGLAccountLedger,
  getTrialBalance,
  postJournalEntry,
  reverseJournalEntry,
} from "../services/gl.service.js";
import { LedgerError } from "../services/ledger.service.js";
import { paiseToRupees } from "../utils/money.js";

const JOURNAL_POPULATE = [
  { path: "lines.glAccount", select: "accountCode accountName category" },
  { path: "postedBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalJournal", select: "journalNumber" },
];

// SEED DEFAULT CHART OF ACCOUNTS
export const seedDefaultCOA = async (req, res) => {
  try {
    const result = await ensureDefaultChartOfAccounts(req.user._id);
    return res.status(200).json({
      success: true,
      message:
        result.createdCount > 0
          ? `Seeded ${result.createdCount} default GL account(s)`
          : "Default Chart of Accounts already present",
      data: result.accounts,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Seed COA error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to seed Chart of Accounts",
    });
  }
};

// GET CHART OF ACCOUNTS
export const getGLAccounts = async (req, res) => {
  try {
    const { category, status, search } = req.query;
    const filter = {};

    if (category) filter.category = category;
    if (status) filter.status = status;

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      filter.$or = [
        { accountCode: { $regex: escaped, $options: "i" } },
        { accountName: { $regex: escaped, $options: "i" } },
      ];
    }

    const accounts = await GLAccount.find(filter)
      .sort({ accountCode: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: accounts,
    });
  } catch (error) {
    console.error("Get GL accounts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch GL accounts",
    });
  }
};

// CREATE GL ACCOUNT
export const createGLAccount = async (req, res) => {
  try {
    const { accountCode, accountName, category, description } = req.body;

    if (!accountCode?.trim() || !accountName?.trim() || !category) {
      return res.status(400).json({
        success: false,
        message: "Account code, account name, and category are required",
      });
    }

    const account = await GLAccount.create({
      accountCode: accountCode.trim().toUpperCase(),
      accountName: accountName.trim(),
      category,
      description: description?.trim() || "",
      createdBy: req.user._id,
    });

    return res.status(201).json({
      success: true,
      message: "GL account created successfully",
      data: account,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "GL account code already exists",
      });
    }

    if (error?.name === "ValidationError") {
      const firstMsg = Object.values(error.errors)[0]?.message;
      return res.status(400).json({
        success: false,
        message: firstMsg || "Validation failed",
      });
    }

    console.error("Create GL account error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create GL account",
    });
  }
};

// UPDATE GL ACCOUNT STATUS
export const updateGLAccountStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid GL account ID",
      });
    }

    if (!["active", "inactive"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be active or inactive",
      });
    }

    const existing = await GLAccount.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "GL account not found",
      });
    }

    if (existing.isSystem && status === "inactive") {
      return res.status(400).json({
        success: false,
        message: "Core system GL accounts cannot be deactivated",
      });
    }

    existing.status = status;
    existing.updatedBy = req.user._id;
    await existing.save();

    return res.status(200).json({
      success: true,
      message: "GL account status updated",
      data: existing,
    });
  } catch (error) {
    console.error("Update GL account status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update GL account status",
    });
  }
};

// ACCOUNT-WISE GL LEDGER
export const getGLAccountLedgerHandler = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 20)
    );

    const data = await getGLAccountLedger({
      glAccountId: req.params.id,
      page,
      limit,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Get GL account ledger error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch GL account ledger",
    });
  }
};

// POST MANUAL JOURNAL ENTRY
export const createJournalEntry = async (req, res) => {
  try {
    const { narration, lines, entryDate } = req.body;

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

      const existing = await JournalEntry.findOne({ idempotencyKey }).populate(
        JOURNAL_POPULATE
      );
      if (existing) {
        if (existing.postedBy?._id?.toString() !== req.user._id.toString()) {
          return res.status(409).json({
            success: false,
            message: "Idempotency key is already in use",
          });
        }
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Journal entry already posted",
          data: existing,
        });
      }
    }

    let parsedDate = new Date();
    if (entryDate) {
      parsedDate = new Date(entryDate);
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "Please provide a valid entry date",
        });
      }
    }

    const journal = await postJournalEntry({
      narration,
      lines,
      postedBy: req.user._id,
      sourceModule: "manual",
      entryDate: parsedDate,
      idempotencyKey,
    });

    const populated = await JournalEntry.findById(journal._id).populate(
      JOURNAL_POPULATE
    );

    return res.status(201).json({
      success: true,
      message: "Journal entry posted successfully",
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
      const existing = await JournalEntry.findOne({ idempotencyKey }).populate(
        JOURNAL_POPULATE
      );
      if (
        existing &&
        existing.postedBy?._id?.toString() === req.user._id.toString()
      ) {
        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          message: "Journal entry already posted",
          data: existing,
        });
      }
      return res.status(409).json({
        success: false,
        message: "Idempotency key is already in use",
      });
    }

    console.error("Create journal entry error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to post journal entry",
    });
  }
};

// GET JOURNAL ENTRIES
export const getJournalEntries = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      50,
      Math.max(1, Number.parseInt(req.query.limit, 10) || 10)
    );

    const { sourceModule, status, search } = req.query;
    const filter = {};

    if (sourceModule) filter.sourceModule = sourceModule;
    if (status) filter.status = status;

    if (search?.trim()) {
      const escaped = search
        .trim()
        .slice(0, 100)
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      filter.$or = [
        { journalNumber: { $regex: escaped, $options: "i" } },
        { referenceNumber: { $regex: escaped, $options: "i" } },
        { narration: { $regex: escaped, $options: "i" } },
      ];
    }

    const [journals, total] = await Promise.all([
      JournalEntry.find(filter)
        .populate(JOURNAL_POPULATE)
        .sort({ entryDate: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),

      JournalEntry.countDocuments(filter),
    ]);

    const formatted = journals.map((j) => ({
      ...j,
      totalDebit: paiseToRupees(j.totalDebitPaise),
      totalCredit: paiseToRupees(j.totalCreditPaise),
    }));

    return res.status(200).json({
      success: true,
      data: formatted,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get journal entries error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch journal entries",
    });
  }
};

// REVERSE JOURNAL ENTRY
export const reverseJournalEntryHandler = async (req, res) => {
  try {
    const reversal = await reverseJournalEntry({
      journalId: req.params.id,
      reversedBy: req.user._id,
      reversalReason: req.body?.reversalReason,
    });

    const populated = await JournalEntry.findById(reversal._id).populate(
      JOURNAL_POPULATE
    );

    return res.status(200).json({
      success: true,
      message: "Journal entry reversed successfully",
      data: populated,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Reverse journal entry error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reverse journal entry",
    });
  }
};

// TRIAL BALANCE
export const getTrialBalanceHandler = async (req, res) => {
  try {
    const data = await getTrialBalance({ asOfDate: req.query.asOfDate });
    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    if (error instanceof LedgerError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("Trial balance error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to compute trial balance",
    });
  }
};
