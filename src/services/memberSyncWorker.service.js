import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import Customer from "../models/Customer.js";
import User from "../models/user.model.js";
import WebsiteMember from "../models/WebsiteMember.js";
import { sendPortalTemporaryPasswordEmail } from "../utils/emailService.js";
import {
  assertUniqueCustomerIdentifiers,
  generateTemporaryPortalPassword,
} from "./customerHelpers.service.js";
import { trimSlice } from "./memberFieldNormalization.service.js";
import {
  findLinkedApplicationForMember,
  loadBranchSyncContext,
  mapWebsiteMemberToCustomerPayload,
  matchCbsBranchId,
  mergeMemberWithApplication,
} from "./memberMapping.service.js";

const DEFAULT_SYNC_INTERVAL_MS = 30 * 1000;
const MIN_SYNC_INTERVAL_MS = 5 * 1000;
const STARTUP_DELAY_MS = 5 * 1000;

let syncRunning = false;
let workerStarted = false;
const skippedMemberCache = new Map();

const getMemberVersionKey = (member) =>
  member?.updatedAt ? new Date(member.updatedAt).toISOString() : "no-ts";

export const getMemberSyncErrorReason = (memberId) => {
  if (!memberId) return "";
  return skippedMemberCache.get(String(memberId).trim())?.reason || "";
};

const markMemberSkipped = (memberId, versionKey, reason, logError = true) => {
  const prev = skippedMemberCache.get(memberId);
  skippedMemberCache.set(memberId, { versionKey, reason });
  if (logError && (!prev || prev.versionKey !== versionKey || prev.reason !== reason)) {
    console.warn(`[member-sync] Skipped member ${memberId}: ${reason}`);
  }
};

const syncSingleWebsiteMember = async (
  member,
  branchContext,
  { forceRetry = false, application = undefined } = {}
) => {
  const memberId = trimSlice(member?.memberId);
  const versionKey = getMemberVersionKey(member);

  if (!forceRetry && skippedMemberCache.get(memberId)?.versionKey === versionKey) {
    return "cached_skip";
  }

  const linkedApp =
    application !== undefined
      ? application
      : await findLinkedApplicationForMember(member);
  const mergedMember = mergeMemberWithApplication(member, linkedApp);
  const resolvedBranchId = matchCbsBranchId(
    mergedMember?.membershipDetails?.branch || mergedMember?.branch,
    branchContext?.activeBranches,
    branchContext?.defaultBranchId ?? null
  );

  const mapped = mapWebsiteMemberToCustomerPayload(mergedMember, resolvedBranchId);
  if (mapped.skipReason) {
    return "ineligible";
  }
  if (mapped.error) {
    markMemberSkipped(memberId, versionKey, mapped.error);
    return "failed";
  }

  const { payload } = mapped;

  try {
    if (payload.membershipPaymentId) {
      const paymentClash = await Customer.findOne({
        membershipPaymentId: payload.membershipPaymentId,
      })
        .select("_id customerCode membershipId")
        .lean();
      if (paymentClash) {
        markMemberSkipped(
          memberId,
          versionKey,
          `Payment UTR (${payload.membershipPaymentId}) already linked to customer ${paymentClash.customerCode}.`
        );
        return "failed";
      }
    }

    await assertUniqueCustomerIdentifiers({
      phone: payload.phone,
      email: payload.email,
      aadhaarNumber: payload.aadhaarNumber,
      panNumber: payload.panNumber,
    });

    const userEmailClash = await User.findOne({ email: payload.email })
      .select("_id")
      .lean();
    if (userEmailClash) {
      markMemberSkipped(
        memberId,
        versionKey,
        `Email (${payload.email}) is already registered to an existing CBS user account.`
      );
      return "failed";
    }
  } catch (err) {
    markMemberSkipped(memberId, versionKey, err.message || "Identifier conflict.");
    return "failed";
  }

  const temporaryPassword = generateTemporaryPortalPassword();
  const session = await mongoose.startSession();
  let createdCustomer = null;
  let alreadySynced = false;

  try {
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);

    await session.withTransaction(async () => {
      const existingCustomer = await Customer.findOne({
        membershipId: memberId,
      })
        .select("_id")
        .session(session)
        .lean();

      if (existingCustomer) {
        alreadySynced = true;
        return;
      }

      const [customer] = await Customer.create([payload], { session });
      const isAssociateMember =
        mergedMember?.role === "associate" ||
        /associate/i.test(String(mergedMember?.membershipType || ""));

      const [portalUser] = await User.create(
        [
          {
            name: customer.fullName,
            email: payload.email,
            password: passwordHash,
            role: "customer",
            isAssociate: isAssociateMember,
            ...(isAssociateMember ? { associateMemberId: memberId } : {}),
            websiteMember: member._id,
            customer: customer._id,
            status: "active",
            mustChangePassword: true,
          },
        ],
        { session }
      );

      customer.user = portalUser._id;
      await customer.save({ session });
      createdCustomer = customer;
    });
  } catch (err) {
    if (err?.code === 11000) {
      markMemberSkipped(
        memberId,
        versionKey,
        "Duplicate member, payment, phone, email, PAN, or Aadhaar detected."
      );
    } else {
      markMemberSkipped(
        memberId,
        versionKey,
        err?.message || "Database error during member sync."
      );
    }
    return "failed";
  } finally {
    await session.endSession();
  }

  if (alreadySynced || !createdCustomer) {
    return "already_synced";
  }

  skippedMemberCache.delete(memberId);

  const emailResult = await sendPortalTemporaryPasswordEmail({
    to: payload.email,
    customerName: createdCustomer.fullName,
    customerCode: createdCustomer.customerCode,
    temporaryPassword,
    isReset: false,
  });

  console.log(
    `[member-sync] Synced member ${memberId} -> customer ${createdCustomer.customerCode} (email: ${emailResult?.delivered ? "sent" : emailResult?.mode || "failed"})`
  );

  return "synced";
};

/**
 * Polls the shared `members` collection for active ₹200-paid Utkal Website members
 * that do not yet have a corresponding CBS Customer in `cbs.customers`, creates the
 * Customer + portal User (kycStatus="pending"), and emails one-time credentials.
 */
export const runMemberSyncJob = async () => {
  if (syncRunning) {
    return { alreadyRunning: true };
  }

  syncRunning = true;
  const summary = {
    scanned: 0,
    synced: 0,
    alreadySynced: 0,
    ineligible: 0,
    failed: 0,
    ranAt: new Date().toISOString(),
  };

  try {
    const existingCustomers = await Customer.find({
      membershipId: { $exists: true, $nin: [null, ""] },
    })
      .select("membershipId")
      .lean();
    const syncedMembershipIds = new Set(
      existingCustomers.map((c) => c.membershipId)
    );

    const branchContext = await loadBranchSyncContext();

    const cursor = WebsiteMember.find({ status: "active" })
      .sort({ createdAt: 1 })
      .lean()
      .cursor({ batchSize: 100 });

    for await (const member of cursor) {
      summary.scanned += 1;
      const memberId = trimSlice(member?.memberId);
      if (memberId && syncedMembershipIds.has(memberId)) {
        summary.alreadySynced += 1;
        continue;
      }

      const outcome = await syncSingleWebsiteMember(member, branchContext);
      if (outcome === "synced") {
        summary.synced += 1;
        if (memberId) syncedMembershipIds.add(memberId);
      } else if (outcome === "already_synced") {
        summary.alreadySynced += 1;
        if (memberId) syncedMembershipIds.add(memberId);
      } else if (outcome === "ineligible") {
        summary.ineligible += 1;
      } else {
        summary.failed += 1;
      }
    }
  } finally {
    syncRunning = false;
  }

  return summary;
};

export const syncWebsiteMemberById = async (idOrMemberId) => {
  const cleanId = trimSlice(idOrMemberId);
  if (!cleanId) {
    return { status: "not_found", reason: "Member identifier is required." };
  }

  const query = mongoose.isValidObjectId(cleanId)
    ? { $or: [{ _id: cleanId }, { memberId: cleanId }] }
    : { memberId: cleanId };

  const member = await WebsiteMember.findOne(query).lean();
  if (!member) {
    return { status: "not_found", reason: "Website member not found." };
  }

  const memberId = trimSlice(member.memberId);
  const existingCustomer = memberId
    ? await Customer.findOne({ membershipId: memberId })
        .select("_id customerCode kycStatus status")
        .lean()
    : null;

  if (existingCustomer) {
    return { status: "already_synced", customer: existingCustomer };
  }

  const branchContext = await loadBranchSyncContext();
  const linkedApp = await findLinkedApplicationForMember(member);
  const outcome = await syncSingleWebsiteMember(member, branchContext, {
    forceRetry: true,
    application: linkedApp,
  });

  if (outcome === "synced" || outcome === "already_synced") {
    const syncedCustomer = await Customer.findOne({ membershipId: memberId })
      .select("_id customerCode kycStatus status")
      .lean();
    return { status: outcome, customer: syncedCustomer };
  }

  if (outcome === "ineligible") {
    const merged = mergeMemberWithApplication(member, linkedApp);
    const mapped = mapWebsiteMemberToCustomerPayload(
      merged,
      branchContext.defaultBranchId
    );
    return {
      status: "ineligible",
      reason: mapped.skipReason || "Member is not eligible for CBS sync.",
    };
  }

  return {
    status: "failed",
    reason: getMemberSyncErrorReason(memberId) || "Failed to sync member.",
  };
};

const resolveSyncIntervalMs = () => {
  const raw = Number(process.env.MEMBER_SYNC_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= MIN_SYNC_INTERVAL_MS) {
    return raw;
  }
  return DEFAULT_SYNC_INTERVAL_MS;
};

export const startMemberSyncWorker = () => {
  if (workerStarted) return;
  if (String(process.env.MEMBER_SYNC_ENABLED || "").trim().toLowerCase() === "false") {
    console.log("[member-sync] Worker disabled via MEMBER_SYNC_ENABLED=false");
    return;
  }

  workerStarted = true;
  const intervalMs = resolveSyncIntervalMs();

  const startupTimer = setTimeout(() => {
    runMemberSyncJob().catch((err) =>
      console.error("[member-sync] Startup run failed:", err)
    );
  }, STARTUP_DELAY_MS);
  startupTimer.unref?.();

  const interval = setInterval(() => {
    runMemberSyncJob().catch((err) =>
      console.error("[member-sync] Scheduled run failed:", err)
    );
  }, intervalMs);
  interval.unref?.();

  console.log(`[member-sync] Worker scheduled every ${intervalMs}ms`);
};
