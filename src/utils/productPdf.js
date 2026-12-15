import crypto from "crypto";
import PDFDocument from "pdfkit";
import { deriveStatementPdfPassword } from "./statementPdf.js";

const formatRs = (amount) => {
  const num = Number(amount || 0);
  return `Rs. ${num.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const formatDatePdf = (val) => {
  if (!val) return "-";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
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

const createProtectedDoc = ({ customer, title, subject }) => {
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
      Title: title,
      Author: "New Utkal Finance Ltd.",
      Subject: subject,
    },
  });

  return { doc, hasDob };
};

const drawHeaderBanner = (doc, subtitle) => {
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
    .text(`Personal NetBanking — ${subtitle}`, 52, 64);
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor("#E2E8F0")
    .text(`Generated: ${formatDateTimePdf(new Date())}`, 360, 54, {
      width: 185,
      align: "right",
    });
};

const drawFooter = (doc, y) => {
  const footerY = y > 750 ? (doc.addPage(), 50) : y + 14;
  doc
    .moveTo(40, footerY)
    .lineTo(555, footerY)
    .strokeColor("#CBD5E1")
    .lineWidth(0.75)
    .stroke();
  doc
    .font("Helvetica")
    .fontSize(7.5)
    .fillColor("#64748B")
    .text(
      "This is a computer-generated password-protected document from New Utkal Finance Ltd. NetBanking. No physical signature is required.",
      40,
      footerY + 6,
      { width: 515, align: "center" }
    );
};

const drawKeyValueGrid = (doc, startY, rows) => {
  let y = startY;
  for (let i = 0; i < rows.length; i += 2) {
    const [leftLabel, leftVal] = rows[i];
    const rightPair = rows[i + 1];

    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor("#64748B")
      .text(leftLabel, 45, y, { width: 240 });
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor("#0F172A")
      .text(String(leftVal ?? "-"), 45, y + 11, { width: 240 });

    if (rightPair) {
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor("#64748B")
        .text(rightPair[0], 305, y, { width: 245 });
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor("#0F172A")
        .text(String(rightPair[1] ?? "-"), 305, y + 11, { width: 245 });
    }

    y += 30;
    doc
      .moveTo(40, y - 4)
      .lineTo(555, y - 4)
      .strokeColor("#F1F5F9")
      .lineWidth(0.6)
      .stroke();
  }
  return y;
};

/**
 * Generates a password-protected Fixed Deposit Certificate PDF Buffer.
 */
export const buildProtectedFdCertificatePdfBuffer = ({ customer, fd }) =>
  new Promise((resolve, reject) => {
    const { doc, hasDob } = createProtectedDoc({
      customer,
      title: `Fixed Deposit Certificate - ${fd.fdNumber}`,
      subject: "Password-Protected Fixed Deposit Certificate",
    });

    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve({ buffer: Buffer.concat(chunks), hasDob }));
    doc.on("error", reject);

    drawHeaderBanner(doc, "Fixed Deposit Certificate");

    const principal = (fd.principalPaise || 0) / 100;
    const maturity = (fd.maturityAmountPaise || 0) / 100;
    const interest = Math.max(0, maturity - principal);
    const branchLabel = customer?.homeBranch?.branchName
      ? `${customer.homeBranch.branchName}${customer.homeBranch.ifscCode ? ` (${customer.homeBranch.ifscCode})` : ""}`
      : "-";

    // Summary Strip
    doc
      .save()
      .strokeColor("#E2E8F0")
      .fillColor("#F8FAFC")
      .roundedRect(40, 96, 515, 58, 4)
      .fillAndStroke()
      .restore();

    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor("#64748B")
      .text("PRINCIPAL AMOUNT", 52, 106)
      .text("EXPECTED MATURITY", 225, 106)
      .text("MATURITY DATE", 405, 106);

    doc
      .font("Helvetica-Bold")
      .fontSize(12)
      .fillColor("#0F172A")
      .text(formatRs(principal), 52, 120)
      .fillColor("#1E3A8A")
      .text(formatRs(maturity), 225, 120)
      .fillColor("#0F172A")
      .text(formatDatePdf(fd.maturityDate), 405, 120);

    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor("#047857")
      .text(`+${formatRs(interest)} interest`, 225, 136);

    const endY = drawKeyValueGrid(doc, 170, [
      ["FD Certificate Number", fd.fdNumber],
      ["Receipt Number", fd.receiptNumber || "-"],
      ["Customer Name", customer?.fullName || "-"],
      ["Customer Code (CIF)", customer?.customerCode || "-"],
      ["Linked Account", fd.account?.accountNumber || "-"],
      ["Home Branch", branchLabel],
      [
        "Interest Rate",
        `${fd.interestRate}% p.a. (${fd.compoundingFrequency || "quarterly"})`,
      ],
      ["Tenure", `${fd.tenureMonths} months`],
      ["Opened On", formatDatePdf(fd.openedAt || fd.createdAt)],
      ["Maturity Date", formatDatePdf(fd.maturityDate)],
      ["Auto-Renew", fd.autoRenew ? "Yes" : "No"],
      ["Status", String(fd.status || "active").replaceAll("_", " ").toUpperCase()],
    ]);

    drawFooter(doc, endY + 12);
    doc.end();
  });

/**
 * Generates a password-protected Recurring Deposit Statement & Installment Schedule PDF Buffer.
 */
export const buildProtectedRdStatementPdfBuffer = ({ customer, rd }) =>
  new Promise((resolve, reject) => {
    const { doc, hasDob } = createProtectedDoc({
      customer,
      title: `Recurring Deposit Statement - ${rd.rdNumber}`,
      subject: "Password-Protected Recurring Deposit Certificate & Schedule",
    });

    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve({ buffer: Buffer.concat(chunks), hasDob }));
    doc.on("error", reject);

    drawHeaderBanner(doc, "Recurring Deposit Statement & Schedule");

    const installments = Array.isArray(rd.installments) ? rd.installments : [];
    const paidInstallments = installments.filter((i) => i.status === "paid");
    const depositedSoFar =
      paidInstallments.reduce((s, i) => s + (i.amountPaise || 0), 0) / 100;

    const endMetaY = drawKeyValueGrid(doc, 98, [
      ["RD Number", rd.rdNumber],
      ["Status", String(rd.status || "active").replaceAll("_", " ").toUpperCase()],
      ["Customer Name", customer?.fullName || "-"],
      ["Customer Code (CIF)", customer?.customerCode || "-"],
      ["Monthly Installment", formatRs((rd.monthlyInstallmentPaise || 0) / 100)],
      ["Deposited So Far", `${formatRs(depositedSoFar)} (${paidInstallments.length}/${rd.tenureMonths})`],
      ["Interest Rate & Tenure", `${rd.interestRate}% p.a. • ${rd.tenureMonths} months`],
      ["Expected Maturity", `${formatRs((rd.maturityAmountPaise || 0) / 100)} on ${formatDatePdf(rd.maturityDate)}`],
    ]);

    const drawRdHeader = (y) => {
      doc.save().fillColor("#F1F5F9").rect(40, y, 515, 20).fill().restore();
      doc
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor("#475569")
        .text("#", 46, y + 6, { width: 28 })
        .text("DUE DATE", 76, y + 6, { width: 85 })
        .text("AMOUNT", 164, y + 6, { width: 85, align: "right" })
        .text("STATUS", 262, y + 6, { width: 65 })
        .text("PAID ON", 332, y + 6, { width: 85 })
        .text("RECEIPT", 420, y + 6, { width: 130 });
      return y + 24;
    };

    let y = drawRdHeader(endMetaY + 8);
    for (const inst of installments) {
      if (y > 745) {
        doc.addPage();
        y = drawRdHeader(40);
      }
      doc
        .font("Helvetica")
        .fontSize(7.5)
        .fillColor("#0F172A")
        .text(`#${inst.installmentNumber}`, 46, y, { width: 28 })
        .text(formatDatePdf(inst.dueDate), 76, y, { width: 85 })
        .text(formatRs((inst.amountPaise || 0) / 100), 164, y, {
          width: 85,
          align: "right",
        })
        .fillColor(
          inst.status === "paid"
            ? "#047857"
            : inst.status === "missed"
              ? "#B91C1C"
              : "#475569"
        )
        .text(String(inst.status || "pending").toUpperCase(), 262, y, {
          width: 65,
        })
        .fillColor("#475569")
        .text(inst.paidAt ? formatDatePdf(inst.paidAt) : "-", 332, y, {
          width: 85,
        })
        .text(inst.receiptNumber || "-", 420, y, { width: 130 });

      y += 16;
    }

    drawFooter(doc, y + 8);
    doc.end();
  });

/**
 * Generates a password-protected Loan Summary & EMI Repayment Schedule PDF Buffer.
 */
export const buildProtectedLoanSchedulePdfBuffer = ({ customer, loan }) =>
  new Promise((resolve, reject) => {
    const { doc, hasDob } = createProtectedDoc({
      customer,
      title: `Loan Repayment Schedule - ${loan.loanNumber}`,
      subject: "Password-Protected Loan Repayment & EMI Schedule",
    });

    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve({ buffer: Buffer.concat(chunks), hasDob }));
    doc.on("error", reject);

    drawHeaderBanner(doc, "Loan Summary & EMI Repayment Schedule");

    const schedule = Array.isArray(loan.emiSchedule) ? loan.emiSchedule : [];
    const paidCount = schedule.filter((i) => i.status === "paid").length;

    const endMetaY = drawKeyValueGrid(doc, 98, [
      ["Loan Account Number", loan.loanNumber],
      ["Status", String(loan.status || "-").toUpperCase()],
      ["Borrower Name", customer?.fullName || "-"],
      ["Customer Code (CIF)", customer?.customerCode || "-"],
      ["Product / Type", loan.loanProduct?.productName || `${loan.loanType} Loan`],
      [
        "Interest & Frequency",
        `${loan.interestRate}% p.a. • ${loan.repaymentFrequency || "monthly"}`,
      ],
      ["Sanctioned Principal", formatRs((loan.principalPaise || 0) / 100)],
      [
        "Outstanding Principal",
        formatRs(
          loan.status === "closed"
            ? 0
            : (loan.outstandingPrincipalPaise || 0) / 100
        ),
      ],
      ["EMI Amount", formatRs((loan.emiPaise || 0) / 100)],
      ["Repayment Progress", `${paidCount} of ${schedule.length || loan.installmentsCount || loan.tenureMonths} EMIs paid`],
    ]);

    const drawLoanHeader = (y) => {
      doc.save().fillColor("#F1F5F9").rect(40, y, 515, 20).fill().restore();
      doc
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor("#475569")
        .text("#", 45, y + 6, { width: 24 })
        .text("DUE DATE", 72, y + 6, { width: 68 })
        .text("PRINCIPAL", 142, y + 6, { width: 68, align: "right" })
        .text("INTEREST", 214, y + 6, { width: 64, align: "right" })
        .text("EMI", 282, y + 6, { width: 68, align: "right" })
        .text("PAID", 354, y + 6, { width: 68, align: "right" })
        .text("STATUS", 430, y + 6, { width: 55 })
        .text("PAID ON", 488, y + 6, { width: 64 });
      return y + 24;
    };

    let y = drawLoanHeader(endMetaY + 8);
    if (!schedule.length) {
      doc
        .font("Helvetica")
        .fontSize(8.5)
        .fillColor("#64748B")
        .text("EMI schedule will be generated upon disbursement.", 45, y + 4);
      y += 24;
    } else {
      for (const inst of schedule) {
        if (y > 745) {
          doc.addPage();
          y = drawLoanHeader(40);
        }
        doc
          .font("Helvetica")
          .fontSize(7.5)
          .fillColor("#0F172A")
          .text(`#${inst.installmentNumber}`, 45, y, { width: 24 })
          .text(formatDatePdf(inst.dueDate), 72, y, { width: 68 })
          .text(formatRs((inst.principalPaise || 0) / 100), 142, y, {
            width: 68,
            align: "right",
          })
          .text(formatRs((inst.interestPaise || 0) / 100), 214, y, {
            width: 64,
            align: "right",
          })
          .font("Helvetica-Bold")
          .text(formatRs((inst.emiPaise || 0) / 100), 282, y, {
            width: 68,
            align: "right",
          })
          .font("Helvetica")
          .text(formatRs((inst.paidAmountPaise || 0) / 100), 354, y, {
            width: 68,
            align: "right",
          })
          .fillColor(
            inst.status === "paid"
              ? "#047857"
              : inst.status === "overdue"
                ? "#B91C1C"
                : "#475569"
          )
          .text(String(inst.status || "pending").toUpperCase(), 430, y, {
            width: 55,
          })
          .fillColor("#475569")
          .text(inst.paidAt ? formatDatePdf(inst.paidAt) : "-", 488, y, {
            width: 64,
          });

        y += 16;
      }
    }

    drawFooter(doc, y + 8);
    doc.end();
  });
