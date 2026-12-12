import mongoose from "mongoose";
import AssociateCommission from "../models/AssociateCommission.js";
import { canBypassBranchScope, resolveUserBranch } from "./branchScope.service.js";
import { ensureGLAccountsByCodes, postJournalEntry } from "./gl.service.js";
import { LedgerError } from "./ledger.service.js";
import { assertValidObjectId } from "./makerChecker.service.js";
import { generateReferenceCode } from "../utils/generateReferenceCode.js";

export const listAssociateCommissionsForUser = async ({ status, user }) => {
  const filter = {};

  if (user.isAssociate || user.role === "associate") {
    filter.$or = [
      { associateUser: user._id },
      ...(user.associateMemberId
        ? [{ associateMemberId: user.associateMemberId }]
        : []),
    ];
  } else if (!canBypassBranchScope(user)) {
    const userBranch = await resolveUserBranch(user);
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

  return { data: rows, summary: totalsAgg };
};

export const payAssociateCommission = async ({
  id,
  payoutMode = "cash",
  payoutReference = "",
  user,
}) => {
  assertValidObjectId(id, "Invalid commission ID");

  if (!["cash", "account_credit"].includes(payoutMode)) {
    throw new LedgerError("Invalid payout mode", 400);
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
      const glMap = await ensureGLAccountsByCodes(["2006", "1001"], user._id, session);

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
        postedBy: user._id,
        sourceModule: "system",
        referenceId: comm._id,
        referenceNumber: comm.commissionNumber,
        session,
      });

      comm.status = "paid";
      comm.paidBy = user._id;
      comm.paidAt = now;
      comm.payoutMode = payoutMode;
      comm.payoutReference =
        String(payoutReference || "").trim() || generateReferenceCode("CPAY", 3);
      comm.payoutJournalEntry = journal._id;
      await comm.save({ session });
      updatedDoc = comm;
    });

    return updatedDoc;
  } finally {
    await session.endSession();
  }
};
