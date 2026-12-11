import crypto from "crypto";

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes

const timingSafeEqualStr = (a = "", b = "") => {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const parseTimestampMs = (raw = "") => {
  const str = String(raw || "").trim();
  if (!str) return NaN;
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return str.length <= 10 ? num * 1000 : num;
  }
  return Date.parse(str);
};

/**
 * Verifies service-to-service requests from the external Utkal Finance website backend
 * using x-api-key, x-timestamp, and HMAC-SHA256 x-signature over `${timestamp}.${rawBody}`.
 */
export const verifyIntegrationRequest = (req, res, next) => {
  const configuredKey = process.env.INTEGRATION_API_KEY?.trim();
  const configuredSecret = process.env.INTEGRATION_HMAC_SECRET?.trim();

  if (!configuredKey || !configuredSecret) {
    return res.status(503).json({
      success: false,
      message: "External membership integration is not configured on CBS.",
    });
  }

  const providedKey = req.get("x-api-key") || "";
  const rawTimestamp = req.get("x-timestamp") || "";
  const providedSignature = (req.get("x-signature") || "").trim().toLowerCase();

  if (!providedKey || !rawTimestamp || !providedSignature) {
    return res.status(401).json({
      success: false,
      message: "Missing integration authentication headers.",
    });
  }

  if (!timingSafeEqualStr(providedKey, configuredKey)) {
    return res.status(401).json({
      success: false,
      message: "Invalid integration API key.",
    });
  }

  const tsMs = parseTimestampMs(rawTimestamp);
  if (Number.isNaN(tsMs) || Math.abs(Date.now() - tsMs) > MAX_CLOCK_SKEW_MS) {
    return res.status(401).json({
      success: false,
      message: "Integration request timestamp is invalid or expired.",
    });
  }

  const rawBody = typeof req.rawBody === "string" ? req.rawBody : "";
  const expectedSignature = crypto
    .createHmac("sha256", configuredSecret)
    .update(`${rawTimestamp}.${rawBody}`)
    .digest("hex")
    .toLowerCase();

  if (!timingSafeEqualStr(providedSignature, expectedSignature)) {
    return res.status(401).json({
      success: false,
      message: "Invalid integration request signature.",
    });
  }

  return next();
};
