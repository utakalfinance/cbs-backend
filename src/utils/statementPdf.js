import crypto from "crypto";
import PDFDocument from "pdfkit";

const HONORIFIC_PREFIX_RE =
  /^(?:mr|mrs|ms|miss|dr|shri|smt|kumari|prof|er|ca)\.?\s+/i;

/**
 * Derives standard Indian bank PDF statement password (Option 1):
 * First 4 uppercase letters of customer's name (excluding Mr/Ms/Mrs/etc.) + DOB in DDMM format.
 * Example: "Ms. Soni Singh" with DOB 1995-05-10 -> "SONI1005"
 */
export const deriveStatementPdfPassword = ({
  fullName = "",
  dateOfBirth = null,
  customerCode = "",
} = {}) => {
  let cleanName = String(fullName || "").trim();
  while (HONORIFIC_PREFIX_RE.test(cleanName)) {
    cleanName = cleanName.replace(HONORIFIC_PREFIX_RE, "").trim();
  }
  const lettersOnly = cleanName.replace(/[^a-zA-Z]/g, "").toUpperCase();
  const namePart = (lettersOnly || "USER").slice(0, 4).padEnd(4, "X");

  let dobPart = "";
  let hasDob = false;
  if (dateOfBirth) {
    const parsed = new Date(dateOfBirth);
    if (!Number.isNaN(parsed.getTime())) {
      const dd = String(parsed.getUTCDate()).padStart(2, "0");
      const mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
      dobPart = `${dd}${mm}`;
      hasDob = true;
    }
  }

  if (!dobPart) {
    const codeTail = String(customerCode || "")
      .replace(/[^a-zA-Z0-9]/g, "")
      .toUpperCase()
      .slice(-4);
    dobPart = codeTail.padStart(4, "0");
  }

  return {
    password: `${namePart}${dobPart}`,
    hasDob,
  };
};

const formatRs = (amount) => {
  const num = Number(amount || 0);
  const formatted = num.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `Rs. ${formatted}`;
};

const formatDateTimePdf = (val) => {
  if (!val) return "-";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const drawTableHeader = (doc, y) => {
  doc
    .save()
    .fillColor("#F1F5F9")
    .rect(40, y, 515, 20)
    .fill()
    .restore();

  doc
    .font("Helvetica-Bold")
    .fontSize(7.5)
    .fillColor("#475569")
    .text("DATE", 45, y + 6, { width: 82 })
    .text("REFERENCE", 130, y + 6, { width: 100 })
    .text("DESCRIPTION", 234, y + 6, { width: 138 })
    .text("TYPE", 376, y + 6, { width: 34 })
    .text("AMOUNT", 412, y + 6, { width: 68, align: "right" })
    .text("BALANCE", 482, y + 6, { width: 68, align: "right" });

  doc
    .moveTo(40, y + 20)
    .lineTo(555, y + 20)
    .strokeColor("#CBD5E1")
    .lineWidth(0.75)
    .stroke();

  return y + 24;
};

/**
 * Generates an AES/RC4 password-protected PDF account statement Buffer.
 */
export const buildProtectedStatementPdfBuffer = ({
  customer,
  account,
  entries = [],
  filters = {},
}) =>
  new Promise((resolve, reject) => {
    const { password, hasDob } = deriveStatementPdfPassword({
      fullName: customer?.fullName,
      dateOfBirth: customer?.dateOfBirth,
      customerCode: customer?.customerCode,
    });

    const doc = new PDFDocument({
      size: "A4",
      margin: 40,
      userPassword: password,
      ownerPassword: crypto.randomBytes(16).toString("hex"),
      permissions: {
        printing: "highResolution",
        modifying: false,
        copying: true,
        annotating: false,
      },
      info: {
        Title: `Account Statement - ${account?.accountNumber || ""}`,
        Author: "New Utkal Finance Ltd.",
        Subject: "Password-Protected Account Passbook Statement",
      },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () =>
      resolve({
        buffer: Buffer.concat(chunks),
        hasDob,
      })
    );
    doc.on("error", reject);

    // Top Institutional Banner
    doc.save().fillColor("#0B192C").rect(40, 36, 515, 48).fill().restore();
    doc
      .font("Helvetica-Bold")
      .fontSize(13)
      .fillColor("#FFFFFF")
      .text("NEW UTKAL FINANCE LTD.", 52, 46);
    doc
      .font("Helvetica")
      .fontSize(8.5)
      .fillColor("#CBD5E1")
      .text("Personal NetBanking — Account Passbook Statement", 52, 64);

    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor("#E2E8F0")
      .text(`Generated: ${formatDateTimePdf(new Date())}`, 360, 54, {
        width: 185,
        align: "right",
      });

    // Customer & Account Metadata Box
    const metaTop = 96;
    doc
      .save()
      .strokeColor("#E2E8F0")
      .fillColor("#F8FAFC")
      .roundedRect(40, metaTop, 515, 78, 4)
      .fillAndStroke()
      .restore();

    const periodLabel =
      filters.fromDate || filters.toDate
        ? `${filters.fromDate || "Start"} to ${filters.toDate || "Today"}`
        : "Latest 200 entries";
    const branchInfo = account?.branch?.branchName
      ? `${account.branch.branchName}${account.branch.ifscCode ? ` (${account.branch.ifscCode})` : ""}`
      : customer?.homeBranch?.branchName || "-";

    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor("#0F172A")
      .text(customer?.fullName || "-", 52, metaTop + 10, { width: 240 });
    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor("#475569")
      .text(`CIF: ${customer?.customerCode || "-"}`, 52, metaTop + 24)
      .text(`Branch: ${branchInfo}`, 52, metaTop + 38, { width: 245 })
      .text(`Period: ${periodLabel}`, 52, metaTop + 52, { width: 245 });

    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor("#0F172A")
      .text(`A/C: ${account?.accountNumber || "-"}`, 315, metaTop + 10, {
        width: 228,
        align: "right",
      });
    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor("#475569")
      .text(
        `Type: ${String(account?.accountType || "-").replaceAll("_", " ").toUpperCase()}`,
        315,
        metaTop + 24,
        { width: 228, align: "right" }
      )
      .text(`Ledger Balance: ${formatRs(account?.balance)}`, 315, metaTop + 38, {
        width: 228,
        align: "right",
      })
      .text(
        `Available Balance: ${formatRs(account?.availableBalance ?? account?.balance)}`,
        315,
        metaTop + 52,
        { width: 228, align: "right" }
      );

    // Entries Table
    let y = drawTableHeader(doc, metaTop + 92);
    const pageBottom = 770;

    if (!entries.length) {
      doc
        .font("Helvetica")
        .fontSize(9)
        .fillColor("#64748B")
        .text("No transactions match the selected filters.", 45, y + 10);
      y += 32;
    } else {
      for (const entry of entries) {
        if (y > pageBottom - 26) {
          doc.addPage();
          y = drawTableHeader(doc, 40);
        }

        const dateStr = formatDateTimePdf(entry.postedAt || entry.createdAt);
        const refStr = String(entry.transaction?.referenceNumber || "-").slice(0, 26);
        const descStr = String(
          entry.transaction?.description ||
            entry.transaction?.transactionType ||
            "-"
        ).slice(0, 48);
        const isCredit = entry.entryType === "credit";
        const amtStr = `${isCredit ? "+" : "-"}${formatRs(entry.amount)}`;
        const balStr =
          entry.runningBalance !== undefined
            ? formatRs(entry.runningBalance)
            : "-";

        doc
          .font("Helvetica")
          .fontSize(7.5)
          .fillColor("#334155")
          .text(dateStr, 45, y, { width: 82 })
          .text(refStr, 130, y, { width: 100 })
          .fillColor("#0F172A")
          .text(descStr, 234, y, { width: 138 })
          .fillColor(isCredit ? "#047857" : "#334155")
          .text(isCredit ? "CR" : "DR", 376, y, { width: 34 })
          .font("Helvetica-Bold")
          .text(amtStr, 412, y, { width: 68, align: "right" })
          .fillColor("#0F172A")
          .text(balStr, 482, y, { width: 68, align: "right" });

        y += 18;
        doc
          .moveTo(40, y - 3)
          .lineTo(555, y - 3)
          .strokeColor("#F1F5F9")
          .lineWidth(0.5)
          .stroke();
      }
    }

    // Footer Note
    if (y > pageBottom - 36) {
      doc.addPage();
      y = 50;
    }
    doc
      .moveTo(40, y + 12)
      .lineTo(555, y + 12)
      .strokeColor("#CBD5E1")
      .lineWidth(0.75)
      .stroke();
    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor("#64748B")
      .text(
        "This is a computer-generated password-protected statement from New Utkal Finance Ltd. NetBanking. No physical signature is required.",
        40,
        y + 18,
        { width: 515, align: "center" }
      );

    doc.end();
  });
