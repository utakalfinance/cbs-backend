import mongoose from "mongoose";
import Customer from "../models/Customer.js";
import WebsiteApplication from "../models/WebsiteApplication.js";
import WebsiteMember from "../models/WebsiteMember.js";
import {
  getMemberSyncErrorReason,
  mergeMemberWithApplication,
  resolvePaidMembershipAmount,
  runMemberSyncJob,
  syncWebsiteMemberById,
} from "../services/memberSync.service.js";

const MIN_MEMBERSHIP_FEE_INR = 200;

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const loadSyncedCustomerMap = async () => {
  const customers = await Customer.find({
    membershipId: { $exists: true, $nin: [null, ""] },
  })
    .select(
      "_id customerCode fullName status approvalStatus kycStatus membershipId membershipStatus membershipFeeAmount membershipPaidAt portalEnabled homeBranch"
    )
    .populate("homeBranch", "branchCode branchName")
    .lean();

  const map = new Map();
  for (const cust of customers) {
    if (cust.membershipId) {
      map.set(String(cust.membershipId).trim(), cust);
    }
  }
  return map;
};

const classifyMemberSyncState = (member, customerMap) => {
  const memberId = String(member?.memberId || "").trim();
  const cbsCustomer = memberId ? customerMap.get(memberId) || null : null;
  const paidAmount = resolvePaidMembershipAmount(member);
  const eligibleForSync =
    member?.status === "active" &&
    Number.isFinite(paidAmount) &&
    paidAmount >= MIN_MEMBERSHIP_FEE_INR;

  if (cbsCustomer) {
    return {
      syncState: "synced",
      paidAmount,
      eligibleForSync,
      cbsCustomer,
      syncErrorReason: "",
    };
  }

  return {
    syncState: eligibleForSync ? "pending_sync" : "ineligible",
    paidAmount,
    eligibleForSync,
    cbsCustomer: null,
    syncErrorReason: memberId ? getMemberSyncErrorReason(memberId) : "",
  };
};

const loadApplicationsForMembers = async (members = []) => {
  const objectIds = [];
  const refIds = [];
  for (const m of members) {
    if (m?.applicationId && mongoose.isValidObjectId(m.applicationId)) {
      objectIds.push(m.applicationId);
    }
    if (m?.applicationRefId) {
      refIds.push(String(m.applicationRefId).trim());
    }
  }

  if (objectIds.length === 0 && refIds.length === 0) {
    return { byObjectId: new Map(), byRefId: new Map() };
  }

  const orClauses = [];
  if (objectIds.length > 0) orClauses.push({ _id: { $in: objectIds } });
  if (refIds.length > 0) orClauses.push({ applicationId: { $in: refIds } });

  const apps = await WebsiteApplication.find({ $or: orClauses }).lean();
  const byObjectId = new Map();
  const byRefId = new Map();
  for (const app of apps) {
    byObjectId.set(String(app._id), app);
    if (app.applicationId) {
      byRefId.set(String(app.applicationId).trim(), app);
    }
  }
  return { byObjectId, byRefId };
};

const findAppInMaps = (member, appMaps) => {
  if (!appMaps) return null;
  if (member?.applicationId) {
    const byId = appMaps.byObjectId.get(String(member.applicationId));
    if (byId) return byId;
  }
  if (member?.applicationRefId) {
    const byRef = appMaps.byRefId.get(String(member.applicationRefId).trim());
    if (byRef) return byRef;
  }
  return null;
};

const formatMemberListItem = (member, customerMap, application = null) => {
  const merged = mergeMemberWithApplication(member, application);
  const state = classifyMemberSyncState(merged, customerMap);
  const branch =
    merged.membershipDetails?.branch ||
    merged.branch ||
    application?.membershipDetails?.branch ||
    "";
  const introducer =
    merged.membershipDetails?.introducer ||
    application?.membershipDetails?.introducer ||
    "";
  const empId =
    merged.membershipDetails?.empId ||
    application?.membershipDetails?.empId ||
    "";

  return {
    ...merged,
    _id: merged._id,
    memberId: merged.memberId || "",
    applicationId: merged.applicationId || application?._id || null,
    applicationRefId:
      merged.applicationRefId || application?.applicationId || "",
    userId: merged.userId || null,
    name: merged.name || "",
    email: merged.email || merged.contactDetails?.email || "",
    mobile: merged.mobile || merged.contactDetails?.mobile || "",
    membershipType:
      merged.membershipType || merged.membershipDetails?.membershipType || "",
    role: merged.role || "member",
    status: merged.status || "active",
    branch,
    introducer,
    empId,
    joiningDate: merged.joiningDate || merged.createdAt || null,
    credentialsEmailStatus: merged.credentialsEmailStatus || "pending",
    numberOfShares:
      merged.numberOfShares ?? merged.membershipDetails?.numberOfShares ?? 0,
    shareValue: merged.shareValue ?? merged.membershipDetails?.shareValue ?? 0,
    processingFee:
      merged.processingFee ?? merged.membershipDetails?.processingFee ?? 0,
    totalContribution:
      merged.totalContribution ??
      merged.membershipDetails?.totalContribution ??
      0,
    membershipAmount: merged.membershipAmount ?? 0,
    paidAmount: state.paidAmount,
    paymentDetails: merged.paymentDetails || {},
    personalDetails: merged.personalDetails || {},
    addressDetails: merged.addressDetails || {},
    nomineeDetails: merged.nomineeDetails || {},
    documentDetails: merged.documentDetails || {},
    membershipDetails: merged.membershipDetails || {},
    contactDetails: merged.contactDetails || {},
    applicationDetails: application
      ? {
          _id: application._id,
          applicationId: application.applicationId || "",
          status: application.status || "",
          approvalStatus: application.approvalStatus || "",
          submittedAt: application.submittedAt || null,
          reviewedAt: application.reviewedAt || null,
          witnessDetails: application.witnessDetails || null,
          declarationDetails: application.declarationDetails || null,
          paymentDetails: application.paymentDetails || null,
          documentDetails: application.documentDetails || null,
        }
      : null,
    syncState: state.syncState,
    eligibleForSync: state.eligibleForSync,
    syncErrorReason: state.syncErrorReason,
    cbsCustomer: state.cbsCustomer,
    createdAt: merged.createdAt || null,
    updatedAt: merged.updatedAt || null,
  };
};

/**
 * List website members from the shared `members` collection along with their CBS sync status.
 */
export const getWebsiteMembers = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
    const search = String(req.query.search || "").trim();
    const status = String(req.query.status || "").trim();
    const syncStatus = String(req.query.syncStatus || "").trim();
    const credentialsEmailStatus = String(
      req.query.credentialsEmailStatus || ""
    ).trim();

    const customerMap = await loadSyncedCustomerMap();

    const allLightMembers = await WebsiteMember.find({})
      .select(
        "memberId status paymentDetails.amount totalContribution membershipAmount membershipDetails.membershipAmount credentialsEmailStatus"
      )
      .lean();

    const summary = {
      total: allLightMembers.length,
      active: 0,
      paidEligible: 0,
      synced: 0,
      pendingSync: 0,
      pendingKyc: 0,
      kycVerified: 0,
    };

    for (const m of allLightMembers) {
      if (m.status === "active") summary.active += 1;
      const { syncState, eligibleForSync, cbsCustomer } =
        classifyMemberSyncState(m, customerMap);
      if (eligibleForSync) summary.paidEligible += 1;
      if (syncState === "synced") {
        summary.synced += 1;
        if (cbsCustomer?.kycStatus === "verified") {
          summary.kycVerified += 1;
        } else if (cbsCustomer?.kycStatus === "pending") {
          summary.pendingKyc += 1;
        }
      } else if (syncState === "pending_sync") {
        summary.pendingSync += 1;
      }
    }

    const filter = {};
    if (status) {
      filter.status = status;
    }
    if (credentialsEmailStatus) {
      filter.credentialsEmailStatus = credentialsEmailStatus;
    }
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { memberId: rx },
        { name: rx },
        { email: rx },
        { mobile: rx },
        { applicationRefId: rx },
        { "contactDetails.mobile": rx },
        { "contactDetails.email": rx },
        { "paymentDetails.utrNumber": rx },
        { "personalDetails.pan": rx },
      ];
    }

    let docs = [];
    let total = 0;

    if (syncStatus === "synced") {
      filter.memberId = { $in: Array.from(customerMap.keys()) };
      [total, docs] = await Promise.all([
        WebsiteMember.countDocuments(filter),
        WebsiteMember.find(filter)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
      ]);
    } else if (syncStatus === "pending_sync" || syncStatus === "ineligible") {
      const candidates = await WebsiteMember.find(filter)
        .select(
          "_id memberId status paymentDetails.amount totalContribution membershipAmount membershipDetails.membershipAmount createdAt"
        )
        .sort({ createdAt: -1 })
        .lean();

      const matchedIds = [];
      for (const item of candidates) {
        const { syncState } = classifyMemberSyncState(item, customerMap);
        if (syncState === syncStatus) {
          matchedIds.push(item._id);
        }
      }

      total = matchedIds.length;
      const pageIds = matchedIds.slice((page - 1) * limit, page * limit);
      if (pageIds.length > 0) {
        const fetched = await WebsiteMember.find({ _id: { $in: pageIds } }).lean();
        const orderMap = new Map(pageIds.map((id, idx) => [String(id), idx]));
        docs = fetched.sort(
          (a, b) =>
            (orderMap.get(String(a._id)) ?? 0) - (orderMap.get(String(b._id)) ?? 0)
        );
      }
    } else {
      [total, docs] = await Promise.all([
        WebsiteMember.countDocuments(filter),
        WebsiteMember.find(filter)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
      ]);
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const appMaps = await loadApplicationsForMembers(docs);

    return res.status(200).json({
      success: true,
      data: docs.map((m) =>
        formatMemberListItem(m, customerMap, findAppInMaps(m, appMaps))
      ),
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to fetch website members.",
    });
  }
};

/**
 * Fetch full details for one website member from `members` + linked CBS Customer.
 */
export const getWebsiteMemberById = async (req, res) => {
  try {
    const cleanId = String(req.params.id || "").trim();
    if (!cleanId) {
      return res.status(400).json({
        success: false,
        message: "Member ID parameter is required.",
      });
    }

    const query = mongoose.isValidObjectId(cleanId)
      ? { $or: [{ _id: cleanId }, { memberId: cleanId }] }
      : { memberId: cleanId };

    const member = await WebsiteMember.findOne(query).lean();
    if (!member) {
      return res.status(404).json({
        success: false,
        message: "Website member not found.",
      });
    }

    const [customerMap, appMaps] = await Promise.all([
      loadSyncedCustomerMap(),
      loadApplicationsForMembers([member]),
    ]);

    return res.status(200).json({
      success: true,
      data: formatMemberListItem(
        member,
        customerMap,
        findAppInMaps(member, appMaps)
      ),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to fetch website member details.",
    });
  }
};

/**
 * Manually triggers the shared-DB member sync job across all pending members.
 */
export const triggerWebsiteMemberSync = async (req, res) => {
  try {
    const summary = await runMemberSyncJob();
    if (summary.alreadyRunning) {
      return res.status(409).json({
        success: false,
        message: "Member sync job is already running.",
        data: summary,
      });
    }

    res.locals.auditMetadata = summary;

    return res.status(200).json({
      success: true,
      message: `Sync finished: ${summary.synced} newly synced, ${summary.alreadySynced} already synced, ${summary.failed} failed.`,
      data: summary,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || "Member sync failed.",
    });
  }
};

/**
 * Manually syncs (or retries) a single website member into CBS.
 */
export const syncSingleWebsiteMemberById = async (req, res) => {
  try {
    const result = await syncWebsiteMemberById(req.params.id);

    if (result.status === "not_found") {
      return res.status(404).json({ success: false, message: result.reason });
    }
    if (result.status === "ineligible") {
      return res.status(400).json({ success: false, message: result.reason });
    }
    if (result.status === "failed") {
      return res.status(422).json({ success: false, message: result.reason });
    }

    res.locals.auditMetadata = {
      syncStatus: result.status,
      customerCode: result.customer?.customerCode || "",
    };

    return res.status(result.status === "synced" ? 201 : 200).json({
      success: true,
      message:
        result.status === "synced"
          ? `Member synced to CBS as ${result.customer?.customerCode || "active customer"}.`
          : `Member is already synced (${result.customer?.customerCode || "CBS customer"}).`,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || "Failed to sync website member.",
    });
  }
};
