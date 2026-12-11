import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORAGE_ROOT = path.resolve(__dirname, "../../storage/kyc-documents");

const MAX_DOC_BYTES = 2 * 1024 * 1024; // 2 MB
const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

const getStorageKey = () => {
  const raw =
    process.env.PII_ENCRYPTION_KEY?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    "nidhi-bank-dev-kyc-storage-key";
  return crypto.createHash("sha256").update(`kyc-file:${raw}`).digest();
};

const detectMimeFromMagicBytes = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    )
  ) {
    return "image/png";
  }
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  return null;
};

const sanitizeFileName = (name = "document") =>
  String(name)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .slice(0, 120) || "document";

export const saveEncryptedKycDocument = async ({
  customerCode,
  fileName,
  mimeType,
  contentBase64,
}) => {
  if (!contentBase64 || typeof contentBase64 !== "string") {
    throw new Error("Document content is required.");
  }

  const stripped = contentBase64.replace(/^data:[^;]+;base64,/, "").trim();
  const rawBuf = Buffer.from(stripped, "base64");

  if (!rawBuf.length) {
    throw new Error("Uploaded document is empty.");
  }
  if (rawBuf.length > MAX_DOC_BYTES) {
    throw new Error("Document size exceeds 2 MB limit.");
  }

  const detectedMime = detectMimeFromMagicBytes(rawBuf);
  if (!detectedMime || !ALLOWED_MIME_TYPES.has(detectedMime)) {
    throw new Error("Unsupported file format. Only JPEG, PNG, WebP, and PDF are allowed.");
  }

  if (mimeType && mimeType !== detectedMime) {
    throw new Error("File content does not match declared MIME type.");
  }

  const safeCode = sanitizeFileName(customerCode || "unknown");
  const safeName = sanitizeFileName(fileName || "kyc-doc");
  const storageKey = path.join(
    safeCode,
    `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.enc`
  );
  const absPath = path.resolve(STORAGE_ROOT, storageKey);
  if (!absPath.startsWith(STORAGE_ROOT + path.sep)) {
    throw new Error("Invalid storage path.");
  }

  await fs.mkdir(path.dirname(absPath), { recursive: true });

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getStorageKey(), iv);
  const encrypted = Buffer.concat([cipher.update(rawBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // File format: [12-byte IV][16-byte authTag][ciphertext]
  await fs.writeFile(absPath, Buffer.concat([iv, authTag, encrypted]));

  return {
    storageKey,
    fileName: safeName,
    mimeType: detectedMime,
  };
};

export const readEncryptedKycDocument = async (storageKey) => {
  if (!storageKey || typeof storageKey !== "string") {
    throw new Error("Invalid document storage key.");
  }

  const absPath = path.resolve(STORAGE_ROOT, storageKey);
  if (!absPath.startsWith(STORAGE_ROOT + path.sep)) {
    throw new Error("Access denied: invalid document path.");
  }

  const packed = await fs.readFile(absPath);
  if (packed.length <= 28) {
    throw new Error("Corrupted encrypted document.");
  }

  const iv = packed.subarray(0, 12);
  const authTag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);

  const decipher = crypto.createDecipheriv("aes-256-gcm", getStorageKey(), iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
};

export const deleteEncryptedKycDocument = async (storageKey) => {
  if (!storageKey || typeof storageKey !== "string") return;
  const absPath = path.resolve(STORAGE_ROOT, storageKey);
  if (!absPath.startsWith(STORAGE_ROOT + path.sep)) return;
  await fs.unlink(absPath).catch(() => {});
};
