import mongoose from "mongoose";
import GLAccount from "../models/GLAccount.js";
import JournalEntry from "../models/JournalEntry.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";
import { LedgerError } from "../utils/LedgerError.js";
import { rupeesToPaise } from "../utils/money.js";

const generateJournalNumber = () => generateReferenceCode("JRN", 3);

/**
 * Atomically posts a balanced double-entry journal entry (Total Debits === Total Credits).
 */
export const postJournalEntry = async ({
  narration,
  lines,
  postedBy,
  sourceModule = "manual",
  referenceId = null,
  referenceNumber = "",
  entryDate = new Date(),
  idempotencyKey = undefined,
  session: externalSession = null,
}) => {
  if (typeof narration !== "string" || !narration.trim()) {
    throw new LedgerError("Journal narration is required", 400);
  }

  if (!Array.isArray(lines) || lines.length < 2) {
    throw new LedgerError(
      "A journal entry must include at least two lines",
      400
    );
  }

  if (!mongoose.Types.ObjectId.isValid(postedBy)) {
    throw new LedgerError("Valid posting user is required", 400);
  }

  const normalizedLines = [];
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;
  const glIds = new Set();

  for (const line of lines) {
    if (!line?.glAccount || !mongoose.Types.ObjectId.isValid(line.glAccount)) {
      throw new LedgerError("Every journal line requires a valid GL account", 400);
    }

    if (!["debit", "credit"].includes(line.entryType)) {
      throw new LedgerError(
        "Journal line entryType must be debit or credit",
        400
      );
    }

    let amountPaise;
    if (line.amountPaise !== undefined && line.amountPaise !== null) {
      if (!Number.isSafeInteger(line.amountPaise) || line.amountPaise < 1) {
        throw new LedgerError(
          "Journal line amountPaise must be a positive integer",
          400
        );
      }
      amountPaise = line.amountPaise;
    } else {
      try {
        amountPaise = rupeesToPaise(line.amount);
      } catch (err) {
        throw new LedgerError(err.message, 400);
      }
    }

    glIds.add(line.glAccount.toString());
    if (line.entryType === "debit") {
      totalDebitPaise += amountPaise;
    } else {
      totalCreditPaise += amountPaise;
    }

    normalizedLines.push({
      glAccount: line.glAccount,
      entryType: line.entryType,
      amountPaise,
      description: line.description?.trim() || "",
    });
  }

  if (totalDebitPaise <= 0 || totalDebitPaise !== totalCreditPaise) {
    throw new LedgerError(
      "Journal entry is unbalanced: Total Debits must equal Total Credits",
      400
    );
  }

  const execute = async (session) => {
    const glAccounts = await GLAccount.find({
      _id: { $in: Array.from(glIds) },
    }).session(session);

    if (glAccounts.length !== glIds.size) {
      throw new LedgerError("One or more GL accounts were not found", 404);
    }

    const inactive = glAccounts.find((a) => a.status !== "active");
    if (inactive) {
      throw new LedgerError(
        `GL account ${inactive.accountCode} (${inactive.accountName}) is inactive`,
        400
      );
    }

    const [created] = await JournalEntry.create(
      [
        {
          journalNumber: generateJournalNumber(),
          entryDate,
          sourceModule,
          referenceId,
          referenceNumber,
          narration: narration.trim(),
          lines: normalizedLines,
          totalDebitPaise,
          totalCreditPaise,
          status: "posted",
          postedBy,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
      ],
      { session }
    );

    return created;
  };

  if (externalSession) {
    return execute(externalSession);
  }

  const session = await mongoose.startSession();
  try {
    let createdEntry = null;
    await session.withTransaction(async () => {
      createdEntry = await execute(session);
    });
    return createdEntry;
  } finally {
    await session.endSession();
  }
};

/**
 * Atomically reverses a posted journal entry with swapped debit/credit contra lines.
 */
export const reverseJournalEntry = async ({
  journalId,
  reversedBy,
  reversalReason,
}) => {
  if (!mongoose.Types.ObjectId.isValid(journalId)) {
    throw new LedgerError("Invalid journal ID", 400);
  }

  if (typeof reversalReason !== "string" || !reversalReason.trim()) {
    throw new LedgerError("Reversal reason is required", 400);
  }

  const session = await mongoose.startSession();

  try {
    let reversalDoc = null;

    await session.withTransaction(async () => {
      const now = new Date();
      const reversalId = new mongoose.Types.ObjectId();

      const original = await JournalEntry.findOneAndUpdate(
        {
          _id: journalId,
          status: "posted",
          reversalJournal: null,
        },
        {
          $set: {
            status: "reversed",
            reversedBy,
            reversedAt: now,
            reversalReason: reversalReason.trim(),
            reversalJournal: reversalId,
          },
        },
        { new: true, session }
      );

      if (!original) {
        const existing = await JournalEntry.findById(journalId).session(session);
        if (!existing) {
          throw new LedgerError("Journal entry not found", 404);
        }
        throw new LedgerError("Journal entry has already been reversed", 409);
      }

      const contraLines = original.lines.map((line) => ({
        glAccount: line.glAccount,
        entryType: line.entryType === "debit" ? "credit" : "debit",
        amountPaise: line.amountPaise,
        description: `Reversal: ${line.description || original.narration}`.slice(
          0,
          200
        ),
      }));

      const [created] = await JournalEntry.create(
        [
          {
            _id: reversalId,
            journalNumber: generateJournalNumber(),
            entryDate: now,
            sourceModule: "reversal",
            referenceId: original._id,
            referenceNumber: original.journalNumber,
            narration: `Reversal of ${original.journalNumber}: ${reversalReason.trim()}`.slice(
              0,
              300
            ),
            lines: contraLines,
            totalDebitPaise: original.totalCreditPaise,
            totalCreditPaise: original.totalDebitPaise,
            status: "posted",
            postedBy: reversedBy,
          },
        ],
        { session }
      );

      reversalDoc = created;
    });

    return reversalDoc;
  } finally {
    await session.endSession();
  }
};
