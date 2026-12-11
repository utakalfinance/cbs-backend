import crypto from "crypto";

const ENCRYPTED_PREFIX = "enc:v1:";
const PAN_HOLDER_TYPES = new Set(["P", "C", "H", "A", "B", "G", "J", "L", "F", "T"]);

// Verhoeff dihedral D5 tables for Aadhaar checksum validation
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

let warnedDevFallback = false;

const derive32ByteKey = (rawKey, domain) => {
  const trimmed = String(rawKey || "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  return crypto.createHash("sha256").update(`${domain}:${trimmed}`).digest();
};

const getEncryptionKey = () => {
  if (process.env.PII_ENCRYPTION_KEY?.trim()) {
    return derive32ByteKey(process.env.PII_ENCRYPTION_KEY, "aes-key");
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("PII_ENCRYPTION_KEY must be configured in production.");
  }

  if (!warnedDevFallback) {
    warnedDevFallback = true;
    console.warn(
      "[security] PII_ENCRYPTION_KEY not set; using derived development fallback key."
    );
  }
  return derive32ByteKey(process.env.JWT_SECRET || "nidhi-bank-dev-pii-key", "aes-key");
};

const getHmacKey = () => {
  if (process.env.PII_HMAC_KEY?.trim()) {
    return derive32ByteKey(process.env.PII_HMAC_KEY, "hmac-key");
  }
  return crypto
    .createHash("sha256")
    .update(Buffer.concat([getEncryptionKey(), Buffer.from(":blind-index")]))
    .digest();
};

export const isEncryptedPii = (value) =>
  typeof value === "string" && value.startsWith(ENCRYPTED_PREFIX);

/**
 * Encrypt sensitive PII strings using AES-256-GCM.
 */
export const encryptPii = (plainText) => {
  if (plainText === null || plainText === undefined) return undefined;
  const str = String(plainText).trim();
  if (!str) return undefined;
  if (isEncryptedPii(str)) return str;

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
};

/**
 * Decrypt AES-256-GCM encrypted PII. Legacy plaintext values pass through unchanged.
 */
export const decryptPii = (value) => {
  if (value === null || value === undefined) return "";
  const str = String(value).trim();
  if (!str) return "";
  if (!isEncryptedPii(str)) return str;

  const payload = str.slice(ENCRYPTED_PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted PII payload.");
  }

  const [ivB64, tagB64, cipherB64] = parts;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivB64, "base64")
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
};

/**
 * Deterministic HMAC-SHA256 blind index for deduplication and exact-match lookup.
 */
export const hashPii = (value, purpose = "generic") => {
  if (value === null || value === undefined) return undefined;
  const plain = decryptPii(value);
  const normalized = plain.trim().toUpperCase();
  if (!normalized) return undefined;

  return crypto
    .createHmac("sha256", getHmacKey())
    .update(`${purpose}:${normalized}`)
    .digest("hex");
};

export const maskAadhaar = (value) => {
  const plain = decryptPii(value);
  if (!plain) return "";
  const digits = plain.replace(/\D/g, "");
  if (digits.length < 4) return "XXXX-XXXX-XXXX";
  return `XXXX-XXXX-${digits.slice(-4)}`;
};

export const maskPan = (value) => {
  const plain = decryptPii(value).toUpperCase();
  if (!plain) return "";
  if (plain.length < 4) return "XXXXXXXXXX";
  return `XXXXXX${plain.slice(-4)}`;
};

export const maskDocumentNumber = (value) => {
  const plain = decryptPii(value);
  if (!plain) return "";
  if (plain.length <= 4) return "****";
  return `${"*".repeat(plain.length - 4)}${plain.slice(-4)}`;
};

export const maskPhone = (value) => {
  const plain = decryptPii(value);
  if (!plain) return "";
  if (plain.length <= 4) return "****";
  return `${"*".repeat(plain.length - 4)}${plain.slice(-4)}`;
};

export const maskEmail = (value) => {
  const plain = String(value || "").trim();
  if (!plain || !plain.includes("@")) return "";
  const [local, domain] = plain.split("@");
  if (local.length <= 1) return `*@${domain}`;
  return `${local[0]}${"*".repeat(Math.min(local.length - 1, 4))}@${domain}`;
};

/**
 * Validate 12-digit Indian Aadhaar number using format and Verhoeff checksum.
 */
export const isValidAadhaar = (value) => {
  if (!value) return false;
  const clean = String(value).replace(/[\s-]/g, "");
  if (!/^[2-9]\d{11}$/.test(clean)) return false;

  let checksum = 0;
  const digits = clean.split("").reverse().map(Number);
  for (let i = 0; i < digits.length; i += 1) {
    checksum = VERHOEFF_D[checksum][VERHOEFF_P[i % 8][digits[i]]];
  }
  return checksum === 0;
};

/**
 * Validate 10-character Indian PAN format and holder-type code (4th character).
 */
export const isValidPan = (value) => {
  if (!value) return false;
  const clean = String(value).trim().toUpperCase();
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(clean)) return false;
  return PAN_HOLDER_TYPES.has(clean[3]);
};

/**
 * Validate RBI Officially Valid Document (OVD) number formats.
 * Returns null if valid, or a human-readable error message string.
 */
export const validateOvdDocument = (docType, docNumber) => {
  if (!docType && !docNumber) return null;
  if (!docType || !String(docNumber || "").trim()) {
    return "Both OVD document type and document number are required together.";
  }

  const clean = String(docNumber).replace(/[\s-]/g, "").toUpperCase();
  switch (docType) {
    case "aadhaar":
      return isValidAadhaar(clean)
        ? null
        : "Aadhaar number must be a valid 12-digit number with valid checksum.";
    case "passport":
      return /^[A-Z0-9]{6,20}$/.test(clean)
        ? null
        : "Passport number must be 6–20 alphanumeric characters.";
    case "voter_id":
      return /^[A-Z]{2,3}\d{7,8}$/.test(clean)
        ? null
        : "Voter ID (EPIC) must follow format like ABC1234567.";
    case "driving_license":
      return /^[A-Z]{2}\d{2}[A-Z0-9]{9,13}$/.test(clean)
        ? null
        : "Driving License must follow Indian DL format (e.g. MH1220110012345).";
    case "nrega_job_card":
    case "npr_letter":
      return clean.length >= 6 && clean.length <= 40
        ? null
        : "Document reference number must be between 6 and 40 characters.";
    default:
      return "Unsupported OVD document type.";
  }
};
