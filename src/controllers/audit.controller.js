import mongoose from "mongoose";
import AuditLog from "../models/AuditLog.js";
import { queryAuditLogs } from "../services/audit.service.js";

const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
};

const toCsv = (headers, rows) => {
  return [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((r) => r.map(escapeCsvCell).join(",")),
  ].join("\n");
};

export const getAuditLogs = async (req, res) => {
  try {
    const {
      module,
      outcome,
      actorRole,
      search,
      fromDate,
      toDate,
      page,
      limit,
    } = req.query;

    const data = await queryAuditLogs({
      module,
      outcome,
      actorRole,
      search,
      fromDate,
      toDate,
      page,
      limit,
    });

    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to fetch audit logs",
    });
  }
};

export const getAuditLogById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid audit log ID" });
    }

    const log = await AuditLog.findById(id)
      .populate("actor", "name email employeeId role branchCode")
      .lean();

    if (!log) {
      return res
        .status(404)
        .json({ success: false, message: "Audit log entry not found" });
    }

    return res.status(200).json({ success: true, data: log });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to load audit log entry",
    });
  }
};

export const exportAuditLogsCsv = async (req, res) => {
  try {
    const { module, outcome, actorRole, search, fromDate, toDate } = req.query;
    const data = await queryAuditLogs({
      module,
      outcome,
      actorRole,
      search,
      fromDate,
      toDate,
      exportAll: true,
    });

    const csv = toCsv(
      [
        "Timestamp (UTC)",
        "Actor Name",
        "Actor Email",
        "Employee ID",
        "Role",
        "Module",
        "Action",
        "Method",
        "Path",
        "Target ID",
        "Status Code",
        "Outcome",
        "IP Address",
        "Summary",
      ],
      data.logs.map((log) => [
        log.createdAt ? new Date(log.createdAt).toISOString() : "",
        log.actorName,
        log.actorEmail,
        log.actorEmployeeId || "-",
        log.actorRole,
        log.module,
        log.action,
        log.method,
        log.path,
        log.targetId || "-",
        log.statusCode,
        log.outcome,
        log.ipAddress || "-",
        log.summary || "",
      ])
    );

    const dateTag = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="nidhi-audit-logs-${dateTag}.csv"`
    );
    return res.status(200).send(csv);
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to export audit logs",
    });
  }
};
