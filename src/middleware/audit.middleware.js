import {
  deriveModuleAndAction,
  extractTargetId,
  recordAuditEvent,
} from "../services/audit.service.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const auditMiddleware = (req, res, next) => {
  const originalJson = res.json.bind(res);
  let capturedBody = null;

  res.json = (body) => {
    capturedBody = body;
    return originalJson(body);
  };

  res.on("finish", () => {
    const url = req.originalUrl || req.url || "";
    if (!url.startsWith("/api/") || url.startsWith("/api/health")) {
      return;
    }

    // Auth endpoints emit richer domain-specific audit records directly in auth.controller.js
    if (url.startsWith("/api/auth/login") || url.startsWith("/api/auth/logout")) {
      return;
    }

    const isMutation = MUTATING_METHODS.has(req.method);
    const isSecurityDenial = res.statusCode === 401 || res.statusCode === 403;
    const isAuditedRead = Boolean(res.locals?.auditRead);

    if (!isMutation && !isSecurityDenial && !isAuditedRead) {
      return;
    }

    const { module, action, cleanPath } = deriveModuleAndAction(req.method, url);
    const outcome =
      res.statusCode >= 200 && res.statusCode < 400
        ? "success"
        : isSecurityDenial
          ? "denied"
          : "failure";

    const targetId = extractTargetId(req, capturedBody);
    const summary =
      capturedBody?.message ||
      `${req.method} ${cleanPath} (${res.statusCode})`;

    recordAuditEvent({
      user: req.user || null,
      module,
      action,
      method: req.method,
      path: cleanPath,
      targetId,
      statusCode: res.statusCode,
      outcome,
      summary,
      ipAddress: req.ip || req.socket?.remoteAddress || "",
      userAgent: req.get("user-agent") || "",
      metadata: {
        body: req.body,
        query: req.query,
        ...(res.locals?.auditMetadata || {}),
      },
    });
  });

  next();
};
