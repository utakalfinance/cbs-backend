import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_STORAGE_ROOT = path.join(BACKEND_ROOT, "storage");
const DEFAULT_CATEGORY = "kyc-documents";

const MAX_DOC_BYTES = 2 * 1024 * 1024; // 2 MB
const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

/**
 * Resolves the root storage directory dynamically so dotenv overrides (e.g.
 * STORAGE_ROOT=/storage) are respected regardless of ES module import order.
 */
export const getStorageRoot = () => {
  const configured = process.env.STORAGE_ROOT?.trim();
  return configured
    ? path.resolve(BACKEND_ROOT, configured)
    : DEFAULT_STORAGE_ROOT;
};

/**
 * Ensures the root storage directory and standard CBS document subfolders exist.
 */
export const ensureStorageDirectories = async (
  categories = ["kyc-documents", "loan-documents"]
) => {
  const root = getStorageRoot();
  await fs.mkdir(root, { recursive: true });
  await Promise.all(
    categories.map((cat) =>
      fs.mkdir(resolveWithinRoot(root, sanitizeSegment(cat, DEFAULT_CATEGORY)), {
        recursive: true,
      })
    )
  );
  return root;
};

const getEncryptionKey = () => {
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

const sanitizeSegment = (value, fallback = "unknown") =>
  String(value || fallback)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 80) || fallback;

const sanitizeFileName = (name = "document") =>
  String(name)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .slice(0, 120) || "document";

const resolveWithinRoot = (root, ...segments) => {
  const absPath = path.resolve(root, ...segments);
  if (!absPath.startsWith(root + path.sep)) {
    throw new Error("Invalid storage path.");
  }
  return absPath;
};

/**
 * Encrypts and stores an uploaded CBS document inside STORAGE_ROOT/<category>/<entityCode>/.
 */
export const saveEncryptedDocument = async ({
  category = DEFAULT_CATEGORY,
  entityCode,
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
    throw new Error(
      "Unsupported file format. Only JPEG, PNG, WebP, and PDF are allowed."
    );
  }

  if (mimeType && mimeType !== detectedMime) {
    throw new Error("File content does not match declared MIME type.");
  }

  const root = getStorageRoot();
  const safeCategory = sanitizeSegment(category, DEFAULT_CATEGORY);
  const safeCode = sanitizeSegment(entityCode || customerCode, "unknown");
  const safeName = sanitizeFileName(fileName || "document");
  const storageKey = path.posix.join(
    safeCategory,
    safeCode,
    `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.enc`
  );
  const absPath = resolveWithinRoot(root, storageKey);

  await fs.mkdir(path.dirname(absPath), { recursive: true });

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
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

const isLegacyUnprefixedKey = (storageKey = "") => {
  const normalized = String(storageKey).replace(/\\/g, "/").replace(/^\/+/, "");
  return normalized.split("/").filter(Boolean).length <= 2;
};

const readFileWithLegacyFallback = async (storageKey) => {
  const root = getStorageRoot();
  const absPath = resolveWithinRoot(root, storageKey);
  try {
    return await fs.readFile(absPath);
  } catch (err) {
    // Support legacy keys saved directly as "<code_or_loan>/<file>.enc" inside kyc-documents/
    if (err?.code === "ENOENT" && isLegacyUnprefixedKey(storageKey)) {
      const legacyPath = resolveWithinRoot(root, DEFAULT_CATEGORY, storageKey);
      return await fs.readFile(legacyPath);
    }
    throw err;
  }
};

/**
 * Reads and decrypts a stored CBS document by storageKey.
 */
export const readEncryptedDocument = async (storageKey) => {
  if (!storageKey || typeof storageKey !== "string") {
    throw new Error("Invalid document storage key.");
  }

  const packed = await readFileWithLegacyFallback(storageKey);
  if (packed.length <= 28) {
    throw new Error("Corrupted encrypted document.");
  }

  const iv = packed.subarray(0, 12);
  const authTag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    iv
  );
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
};

/**
 * Deletes a stored CBS document (including legacy kyc-documents fallback path).
 */
export const deleteEncryptedDocument = async (storageKey) => {
  if (!storageKey || typeof storageKey !== "string") return;
  const root = getStorageRoot();
  try {
    const absPath = resolveWithinRoot(root, storageKey);
    await fs.unlink(absPath);
  } catch (err) {
    if (err?.code === "ENOENT" && isLegacyUnprefixedKey(storageKey)) {
      try {
        const legacyPath = resolveWithinRoot(root, DEFAULT_CATEGORY, storageKey);
        await fs.unlink(legacyPath);
      } catch {
        // ignore missing file
      }
    }
  }
};

export const saveEncryptedKycDocument = (params) =>
  saveEncryptedDocument({ category: DEFAULT_CATEGORY, ...params });

export const readEncryptedKycDocument = readEncryptedDocument;
export const deleteEncryptedKycDocument = deleteEncryptedDocument;
