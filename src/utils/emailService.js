import tls from "tls";
import crypto from "crypto";

const SMTP_TIMEOUT_MS = 10000;

const resolveGmailConfig = () => {
  const gmailUser = process.env.GMAIL_USER?.trim();
  const gmailPass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "").trim();

  if (!gmailUser || !gmailPass) return null;

  return {
    host: "smtp.gmail.com",
    port: 465,
    user: gmailUser,
    pass: gmailPass,
    fromAddress: `"New Utkal Finance Ltd." <${gmailUser}>`,
  };
};

const createLineReader = (socket) => {
  let buffer = "";
  const waiters = [];

  const flush = () => {
    while (waiters.length > 0) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) break;
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      const { resolve } = waiters.shift();
      resolve(line);
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString("utf8");
    flush();
  };

  const onError = (err) => {
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(err);
    }
  };

  const onClose = () => {
    onError(new Error("SMTP connection closed unexpectedly."));
  };

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  const nextLine = () =>
    new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
      flush();
    });

  const readResponse = async () => {
    const lines = [];
    let code = 0;
    while (true) {
      const line = await nextLine();
      lines.push(line);
      const match = line.match(/^(\d{3})([ -])(.*)$/);
      if (!match) {
        throw new Error(`Unexpected SMTP response: ${line}`);
      }
      code = Number(match[1]);
      if (match[2] === " ") break;
    }
    return { code, lines, text: lines.join("\n") };
  };

  const detach = () => {
    socket.off("data", onData);
    socket.off("error", onError);
    socket.off("close", onClose);
  };

  return { readResponse, detach };
};

const sendCommand = async (socket, reader, cmd, expectedCodes) => {
  if (cmd !== null) {
    socket.write(`${cmd}\r\n`);
  }
  const resp = await reader.readResponse();
  if (!expectedCodes.includes(resp.code)) {
    throw new Error(`SMTP error (${resp.code}): ${resp.text}`);
  }
  return resp;
};

const dotStuffBody = (raw) =>
  raw
    .replace(/\r?\n/g, "\r\n")
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");

const encodeMimeHeader = (value = "") => {
  const clean = String(value).replace(/[\r\n]/g, "");
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
};

const buildMimeMessage = ({ from, to, subject, text, html }) => {
  const boundary = `nidhi-${crypto.randomBytes(12).toString("hex")}`;
  const cleanFrom = String(from).replace(/[\r\n]/g, "");
  const cleanTo = String(to).replace(/[\r\n]/g, "");
  const cleanSubject = encodeMimeHeader(subject);

  return [
    `From: ${cleanFrom}`,
    `To: ${cleanTo}`,
    `Subject: ${cleanSubject}`,
    `Message-ID: <${crypto.randomUUID()}@utkalfinance.local>`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset="utf-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    text,
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset="utf-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    html,
    ``,
    `--${boundary}--`,
  ].join("\r\n");
};

export const sendGmail = async ({ to, subject, text, html }) => {
  const config = resolveGmailConfig();
  if (!config) {
    return {
      delivered: false,
      mode: "not_configured",
      reason: "GMAIL_USER and GMAIL_APP_PASSWORD are not configured",
    };
  }

  const { host, port, user, pass, fromAddress } = config;

  const socket = tls.connect({ host, port, servername: host });

  socket.setTimeout(SMTP_TIMEOUT_MS, () => {
    socket.destroy(new Error("Gmail connection timed out."));
  });

  await new Promise((resolve, reject) => {
    const onConnect = () => {
      socket.off("error", onErr);
      resolve();
    };
    const onErr = (err) => {
      socket.off("secureConnect", onConnect);
      reject(err);
    };
    socket.once("secureConnect", onConnect);
    socket.once("error", onErr);
  });

  const reader = createLineReader(socket);

  try {
    await sendCommand(socket, reader, null, [220]);
    const ehlo = await sendCommand(socket, reader, "EHLO localhost", [250]);

    const supportsAuthPlain = ehlo.text.toUpperCase().includes("PLAIN");
    if (supportsAuthPlain) {
      const authToken = Buffer.from(`\u0000${user}\u0000${pass}`, "utf8").toString("base64");
      await sendCommand(socket, reader, `AUTH PLAIN ${authToken}`, [235]);
    } else {
      await sendCommand(socket, reader, "AUTH LOGIN", [334]);
      await sendCommand(socket, reader, Buffer.from(user, "utf8").toString("base64"), [334]);
      await sendCommand(socket, reader, Buffer.from(pass, "utf8").toString("base64"), [235]);
    }

    await sendCommand(socket, reader, `MAIL FROM:<${user}>`, [250]);
    await sendCommand(socket, reader, `RCPT TO:<${to}>`, [250, 251]);
    await sendCommand(socket, reader, "DATA", [354]);

    const mime = buildMimeMessage({ from: fromAddress, to, subject, text, html });
    socket.write(`${dotStuffBody(mime)}\r\n.\r\n`);
    await sendCommand(socket, reader, null, [250]);
    await sendCommand(socket, reader, "QUIT", [221]).catch(() => {});

    return { delivered: true, mode: "gmail" };
  } finally {
    reader.detach();
    socket.destroy();
  }
};

const escapeHtml = (str = "") =>
  String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const sendPortalTemporaryPasswordEmail = async ({
  to,
  customerName,
  customerCode,
  temporaryPassword,
  isReset = false,
}) => {
  const safeName = escapeHtml(customerName);
  const safeCode = escapeHtml(customerCode);
  const safeTo = escapeHtml(to);
  const safePwd = escapeHtml(temporaryPassword);
  const loginUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/login`;
  const subject = isReset
    ? "Utkal Finance NetBanking — One-Time Password Reset"
    : "Welcome to Utkal Finance NetBanking — Your Temporary Login Credentials";

  const text = [
    `Dear ${customerName},`,
    ``,
    isReset
      ? `A NetBanking password reset was issued for your CIF (${customerCode}).`
      : `Your Utkal Finance NetBanking portal access has been enabled for CIF (${customerCode}).`,
    ``,
    `Login URL: ${loginUrl}`,
    `Login Email: ${to}`,
    `One-Time Temporary Password: ${temporaryPassword}`,
    ``,
    `IMPORTANT: For your security, you will be required to change this temporary password immediately after signing in. Do not share this password with anyone, including bank staff.`,
    ``,
    `Regards,`,
    `Utkal Finance Security Team`,
  ].join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.5;">
      <h2 style="color: #1e3a8a; margin-bottom: 8px;">Utkal Finance NetBanking</h2>
      <p>Dear <strong>${safeName}</strong>,</p>
      <p>
        ${
          isReset
            ? `A NetBanking password reset was issued for your CIF (<strong>${safeCode}</strong>).`
            : `Your Utkal Finance NetBanking portal access has been enabled for CIF (<strong>${safeCode}</strong>).`
        }
      </p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 16px 0;">
        <p style="margin: 4px 0;"><strong>Login URL:</strong> <a href="${escapeHtml(loginUrl)}">${escapeHtml(loginUrl)}</a></p>
        <p style="margin: 4px 0;"><strong>Login Email:</strong> ${safeTo}</p>
        <p style="margin: 4px 0;"><strong>One-Time Temporary Password:</strong> <code style="font-size: 15px; background: #fef3c7; padding: 2px 6px; border-radius: 4px;">${safePwd}</code></p>
      </div>
      <p style="color: #92400e; font-size: 13px;">
        <strong>Security Notice:</strong> You must change this temporary password immediately upon first login. Bank staff will never ask you for your personal password.
      </p>
      <p style="font-size: 12px; color: #64748b;">Regards,<br/>Utkal Finance Security Team</p>
    </div>
  `;

  try {
    return await sendGmail({ to, subject, text, html });
  } catch (err) {
    console.error("Failed to send NetBanking email:", err.message);
    return { delivered: false, mode: "smtp_error", reason: err.message };
  }
};

const maskAccountForEmail = (accountNumber = "") => {
  const str = String(accountNumber || "").trim();
  if (!str) return "XXXX";
  if (str.length <= 4) return "XXXX";
  return `${"X".repeat(str.length - 4)}${str.slice(-4)}`;
};

export const MANDATORY_SECURITY_ACCOUNT_EVENTS = new Set([
  "frozen",
  "unfrozen",
  "dormant",
  "closed",
  "nominee_updated",
  "tx_debit",
  "tx_reversal",
  "fd_closed",
  "rd_closed",
  "loan_rejected",
  "loan_foreclosed",
]);

export const shouldSendCustomerEmail = (customer, event = "") => {
  if (!customer?.email || !String(customer.email).trim()) {
    return { allowed: false, reason: "no_email_on_file" };
  }
  const pref = customer.communicationPreference || "both";
  if (["both", "email"].includes(pref)) {
    return { allowed: true, mandatoryOverride: false };
  }
  if (MANDATORY_SECURITY_ACCOUNT_EVENTS.has(event)) {
    return { allowed: true, mandatoryOverride: true };
  }
  return { allowed: false, reason: `communication_preference_${pref}` };
};

const ACCOUNT_EVENT_TEMPLATES = {
  approved: {
    subject: "Account Activated — Utkal Finance",
    title: "Your Bank Account Is Now Active",
    badgeColor: "#15803d",
    badgeBg: "#dcfce7",
    badgeLabel: "Activated",
    buildSummary: ({ maskedAcc, schemeName, branchText }) =>
      `Your savings account (${maskedAcc})${schemeName ? ` under ${schemeName}` : ""}${branchText ? ` at ${branchText}` : ""} has been approved and activated.`,
  },
  rejected: {
    subject: "Account Application Update — Utkal Finance",
    title: "Account Application Not Approved",
    badgeColor: "#b91c1c",
    badgeBg: "#fee2e2",
    badgeLabel: "Rejected",
    buildSummary: ({ maskedAcc }) =>
      `Your savings account application (${maskedAcc}) could not be approved.`,
  },
  frozen: {
    subject: "Important Alert: Account Frozen — Utkal Finance",
    title: "Temporary Restriction Placed on Your Account",
    badgeColor: "#1d4ed8",
    badgeBg: "#dbeafe",
    badgeLabel: "Frozen",
    buildSummary: ({ maskedAcc, freezeLabel }) =>
      `A ${freezeLabel || "freeze"} has been placed on your account (${maskedAcc}).`,
  },
  unfrozen: {
    subject: "Account Restored to Active — Utkal Finance",
    title: "Account Freeze Removed",
    badgeColor: "#15803d",
    badgeBg: "#dcfce7",
    badgeLabel: "Active",
    buildSummary: ({ maskedAcc }) =>
      `The restriction on your account (${maskedAcc}) has been lifted and normal operations are restored.`,
  },
  inactive: {
    subject: "Inactivity Warning (12+ Months) — Utkal Finance",
    title: "Account Inactivity Notice",
    badgeColor: "#a16207",
    badgeBg: "#fef9c3",
    badgeLabel: "Inactive Warning",
    buildSummary: ({ maskedAcc }) =>
      `Your account (${maskedAcc}) has had no customer-initiated transactions for over 12 months and has been marked Inactive. Please perform a transaction or visit your branch to avoid dormancy.`,
  },
  dormant: {
    subject: "Important Notice: Account Marked Dormant — Utkal Finance",
    title: "Account Marked Dormant / Inoperative",
    badgeColor: "#c2410c",
    badgeBg: "#ffedd5",
    badgeLabel: "Dormant",
    buildSummary: ({ maskedAcc }) =>
      `Your account (${maskedAcc}) has had no customer-initiated transactions for over 24 months and is now Dormant. Debit transactions are restricted until KYC-verified reactivation at your branch.`,
  },
  reactivated: {
    subject: "Account Reactivated — Utkal Finance",
    title: "Your Account Has Been Reactivated",
    badgeColor: "#15803d",
    badgeBg: "#dcfce7",
    badgeLabel: "Reactivated",
    buildSummary: ({ maskedAcc }) =>
      `Your previously inactive/dormant account (${maskedAcc}) has been reactivated following KYC verification.`,
  },
  closed: {
    subject: "Account Closure Confirmation — Utkal Finance",
    title: "Account Closed",
    badgeColor: "#374151",
    badgeBg: "#f3f4f6",
    badgeLabel: "Closed",
    buildSummary: ({ maskedAcc, settlementNote }) =>
      `Your account (${maskedAcc}) has been permanently closed.${settlementNote ? ` ${settlementNote}` : ""}`,
  },
  nominee_updated: {
    subject: "Security Alert: Nominee Details Updated — Utkal Finance",
    title: "Nomination Record Updated",
    badgeColor: "#1e3a8a",
    badgeBg: "#dbeafe",
    badgeLabel: "Nominee Updated",
    buildSummary: ({ maskedAcc }) =>
      `The nomination record on your account (${maskedAcc}) has been updated. If you did not authorize this change, please contact your branch immediately.`,
  },
};

const FREEZE_LABELS = {
  debit_freeze: "Debit Freeze (Post No Debits)",
  credit_freeze: "Credit Freeze (Post No Credits)",
  total_freeze: "Total Freeze (All Transactions Blocked)",
};

export const sendAccountLifecycleEmail = async ({
  customer,
  account,
  event,
  reason = "",
  freezeType = "",
  settlementNote = "",
}) => {
  const eligibility = shouldSendCustomerEmail(customer, event);
  if (!eligibility.allowed) {
    return {
      delivered: false,
      mode: "skipped",
      reason: eligibility.reason,
    };
  }

  const template = ACCOUNT_EVENT_TEMPLATES[event];
  if (!template) {
    return {
      delivered: false,
      mode: "skipped",
      reason: "unsupported_event",
    };
  }

  const customerName = customer.fullName || "Valued Customer";
  const maskedAcc = maskAccountForEmail(account?.accountNumber);
  const schemeName = account?.savingsProduct?.productName || "";
  const branchDoc = account?.branch || customer?.homeBranch;
  const branchText = branchDoc?.branchName
    ? `${branchDoc.branchName} (${branchDoc.branchCode || ""}${branchDoc.ifscCode ? `, IFSC: ${branchDoc.ifscCode}` : ""})`
    : "";
  const freezeLabel = FREEZE_LABELS[freezeType] || "";

  const summary = template.buildSummary({
    maskedAcc,
    schemeName,
    branchText,
    freezeLabel,
    settlementNote,
  });

  const cleanReason = String(reason || "").trim();
  const timestamp = new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
  });

  const text = [
    `Dear ${customerName},`,
    ``,
    summary,
    ``,
    `Account Number: ${maskedAcc}`,
    schemeName ? `Scheme: ${schemeName}` : null,
    branchText ? `Branch: ${branchText}` : null,
    cleanReason ? `Details / Reason: ${cleanReason}` : null,
    `Timestamp: ${timestamp}`,
    ``,
    `If you have any questions or did not request this change, please contact your home branch immediately.`,
    ``,
    `Regards,`,
    `Utkal Finance Operations Team`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.55;">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
        <h2 style="color: #1e3a8a; margin: 0;">Utkal Finance</h2>
        <span style="background: ${template.badgeBg}; color: ${template.badgeColor}; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;">
          ${escapeHtml(template.badgeLabel)}
        </span>
      </div>
      <h3 style="margin: 0 0 10px 0; color: #111827;">${escapeHtml(template.title)}</h3>
      <p>Dear <strong>${escapeHtml(customerName)}</strong>,</p>
      <p>${escapeHtml(summary)}</p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 16px 0; font-size: 13px;">
        <p style="margin: 4px 0;"><strong>Account Number:</strong> ${escapeHtml(maskedAcc)}</p>
        ${schemeName ? `<p style="margin: 4px 0;"><strong>Scheme:</strong> ${escapeHtml(schemeName)}</p>` : ""}
        ${branchText ? `<p style="margin: 4px 0;"><strong>Home Branch:</strong> ${escapeHtml(branchText)}</p>` : ""}
        ${cleanReason ? `<p style="margin: 4px 0;"><strong>Reason / Remarks:</strong> ${escapeHtml(cleanReason)}</p>` : ""}
        <p style="margin: 4px 0;"><strong>Date & Time (IST):</strong> ${escapeHtml(timestamp)}</p>
      </div>
      <p style="font-size: 12px; color: #64748b;">
        If you did not authorize or expect this update, please contact your home branch immediately.<br/><br/>
        Regards,<br/>Utkal Finance Operations Team
      </p>
    </div>
  `;

  try {
    const result = await sendGmail({
      to: customer.email,
      subject: template.subject,
      text,
      html,
    });
    return {
      ...result,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  } catch (err) {
    console.error(`Failed to send account ${event} email:`, err.message);
    return {
      delivered: false,
      mode: "smtp_error",
      reason: err.message,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  }
};

const CHANNEL_LABELS = {
  cash: "Cash",
  cheque: "Cheque",
  internal: "Internal",
  transfer: "Account Transfer",
  neft: "NEFT",
  rtgs: "RTGS",
  imps: "IMPS",
  upi: "UPI",
  system: "System",
};

const formatInrFromPaise = (paise = 0) => {
  const rupees = Number(paise || 0) / 100;
  return `₹${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

export const sendTransactionAlertEmail = async ({
  customer,
  account,
  entryType,
  amountPaise,
  availableBalancePaise,
  ledgerBalancePaise,
  transaction,
  postedAt = new Date(),
}) => {
  const isReversal =
    transaction?.category === "reversal" ||
    transaction?.status === "reversed" ||
    /\b(reversal|reversed|refund|bounced)\b/i.test(transaction?.description || "");

  const isDebit = entryType === "debit";
  const eventKey = isReversal ? "tx_reversal" : isDebit ? "tx_debit" : "tx_credit";

  const eligibility = shouldSendCustomerEmail(customer, eventKey);
  if (!eligibility.allowed) {
    return {
      delivered: false,
      mode: "skipped",
      reason: eligibility.reason,
    };
  }

  const customerName = customer.fullName || "Valued Customer";
  const maskedAcc = maskAccountForEmail(account?.accountNumber);
  const amountText = formatInrFromPaise(amountPaise);
  const availableBalanceText = formatInrFromPaise(availableBalancePaise);
  const ledgerBalanceText = formatInrFromPaise(ledgerBalancePaise);
  const refNo = transaction?.referenceNumber || "—";
  const utrNo = transaction?.utrNumber ? String(transaction.utrNumber).trim() : "";
  const channelLabel = CHANNEL_LABELS[transaction?.channel] || "Bank Transaction";
  const description = String(transaction?.description || "").trim() || channelLabel;
  const branchDoc = account?.branch || customer?.homeBranch;
  const branchText = branchDoc?.branchName
    ? `${branchDoc.branchName}${branchDoc.branchCode ? ` (${branchDoc.branchCode})` : ""}`
    : "";

  const timestamp = new Date(postedAt || Date.now()).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });

  const actionVerb = isDebit ? "debited from" : "credited to";
  const typeLabel = isReversal
    ? isDebit
      ? "Reversal (Debit)"
      : "Reversal (Credit)"
    : isDebit
      ? "Debit"
      : "Credit";

  const badgeBg = isReversal ? "#fef3c7" : isDebit ? "#fee2e2" : "#dcfce7";
  const badgeColor = isReversal ? "#92400e" : isDebit ? "#b91c1c" : "#15803d";
  const amountColor = isDebit ? "#b91c1c" : "#15803d";
  const amountPrefix = isDebit ? "-" : "+";

  const subject = isReversal
    ? `Transaction Reversal Alert: ${amountText} (A/c ${maskedAcc}) — New Utkal Finance Ltd.`
    : isDebit
      ? `Debit Alert: ${amountText} debited from A/c ${maskedAcc} — New Utkal Finance Ltd.`
      : `Credit Alert: ${amountText} credited to A/c ${maskedAcc} — New Utkal Finance Ltd.`;

  const summary = isReversal
    ? `A reversal of ${amountText} has been ${actionVerb} your account (${maskedAcc}).`
    : `Your account (${maskedAcc}) has been ${actionVerb} ${amountText}.`;

  const text = [
    `Dear ${customerName},`,
    ``,
    summary,
    ``,
    `Transaction Details:`,
    `Account Number: ${maskedAcc}`,
    `Transaction Type: ${typeLabel}`,
    `Amount: ${amountPrefix}${amountText}`,
    `Mode: ${channelLabel}`,
    `Description: ${description}`,
    `Reference No.: ${refNo}`,
    utrNo ? `UTR / Cheque Ref: ${utrNo}` : null,
    branchText ? `Branch: ${branchText}` : null,
    `Available Balance: ${availableBalanceText}`,
    ledgerBalancePaise !== availableBalancePaise
      ? `Ledger Balance: ${ledgerBalanceText}`
      : null,
    `Date & Time (IST): ${timestamp}`,
    ``,
    `If you did not authorize this transaction, please contact your home branch immediately.`,
    ``,
    `Regards,`,
    `New Utkal Finance Ltd.`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.55;">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px;">
        <h2 style="color: #0b192c; margin: 0; font-size: 18px;">New Utkal Finance Ltd.</h2>
        <span style="background: ${badgeBg}; color: ${badgeColor}; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;">
          ${escapeHtml(typeLabel)}
        </span>
      </div>
      <p style="margin: 0 0 8px 0;">Dear <strong>${escapeHtml(customerName)}</strong>,</p>
      <p style="margin: 0 0 14px 0;">${escapeHtml(summary)}</p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 14px 0; font-size: 13px;">
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 4px 0; color: #475569;">Account Number</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 600; font-family: monospace;">${escapeHtml(maskedAcc)}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0; color: #475569;">Amount</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 700; font-size: 15px; color: ${amountColor};">${escapeHtml(amountPrefix + amountText)}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0; color: #475569;">Mode / Channel</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 500;">${escapeHtml(channelLabel)}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0; color: #475569;">Description</td>
            <td style="padding: 4px 0; text-align: right;">${escapeHtml(description)}</td>
          </tr>
          <tr>
            <td style="padding: 4px 0; color: #475569;">Reference No.</td>
            <td style="padding: 4px 0; text-align: right; font-family: monospace;">${escapeHtml(refNo)}</td>
          </tr>
          ${
            utrNo
              ? `<tr><td style="padding: 4px 0; color: #475569;">UTR / Ref</td><td style="padding: 4px 0; text-align: right; font-family: monospace;">${escapeHtml(utrNo)}</td></tr>`
              : ""
          }
          ${
            branchText
              ? `<tr><td style="padding: 4px 0; color: #475569;">Branch</td><td style="padding: 4px 0; text-align: right;">${escapeHtml(branchText)}</td></tr>`
              : ""
          }
          <tr>
            <td style="padding: 8px 0 4px 0; border-top: 1px solid #e2e8f0; color: #0f172a; font-weight: 600;">Available Balance</td>
            <td style="padding: 8px 0 4px 0; border-top: 1px solid #e2e8f0; text-align: right; color: #0f172a; font-weight: 700;">${escapeHtml(availableBalanceText)}</td>
          </tr>
          ${
            ledgerBalancePaise !== availableBalancePaise
              ? `<tr><td style="padding: 2px 0; color: #64748b; font-size: 12px;">Ledger Balance</td><td style="padding: 2px 0; text-align: right; color: #64748b; font-size: 12px;">${escapeHtml(ledgerBalanceText)}</td></tr>`
              : ""
          }
          <tr>
            <td style="padding: 4px 0; color: #64748b; font-size: 12px;">Date &amp; Time (IST)</td>
            <td style="padding: 4px 0; text-align: right; color: #64748b; font-size: 12px;">${escapeHtml(timestamp)}</td>
          </tr>
        </table>
      </div>
      <p style="font-size: 12px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 10px; margin: 12px 0;">
        <strong>Security Alert:</strong> If you did not authorize this transaction, please contact your home branch immediately. Bank staff will never ask for your password or OTP.
      </p>
      <p style="font-size: 12px; color: #64748b; margin-top: 14px;">
        This is an automated system-generated alert. Please do not reply to this email.<br/>
        Regards,<br/><strong>New Utkal Finance Ltd.</strong>
      </p>
    </div>
  `;

  try {
    const result = await sendGmail({
      to: customer.email,
      subject,
      text,
      html,
    });
    return {
      ...result,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  } catch (err) {
    console.error(`Failed to send transaction ${eventKey} email:`, err.message);
    return {
      delivered: false,
      mode: "smtp_error",
      reason: err.message,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  }
};

export const sendPasswordResetOtpEmail = async ({
  to,
  name = "Valued User",
  otp,
  expiryMinutes = 10,
}) => {
  const safeName = escapeHtml(name);
  const safeOtp = escapeHtml(otp);
  const subject = `Password Reset OTP (${otp}) — New Utkal Finance Ltd.`;

  const text = [
    `Dear ${name},`,
    ``,
    `We received a request to reset your password for New Utkal Finance Ltd.`,
    ``,
    `Your One-Time Password (OTP): ${otp}`,
    `Valid for: ${expiryMinutes} minutes`,
    ``,
    `SECURITY NOTICE: Do not share this OTP with anyone, including bank staff. If you did not request a password reset, please ignore this email and contact your home branch immediately.`,
    ``,
    `Regards,`,
    `New Utkal Finance Ltd. Security Team`,
  ].join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.55;">
      <div style="border-bottom: 1px solid #e2e8f0; padding-bottom: 10px; margin-bottom: 14px;">
        <h2 style="color: #0b192c; margin: 0; font-size: 18px;">New Utkal Finance Ltd.</h2>
        <p style="margin: 2px 0 0 0; font-size: 12px; color: #64748b;">Password Reset Verification</p>
      </div>
      <p style="margin: 0 0 8px 0;">Dear <strong>${safeName}</strong>,</p>
      <p style="margin: 0 0 14px 0;">Use the One-Time Password (OTP) below to reset your account password:</p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 18px; margin: 16px 0; text-align: center;">
        <div style="font-size: 28px; font-weight: 700; letter-spacing: 8px; color: #0b192c; font-family: monospace;">${safeOtp}</div>
        <p style="margin: 8px 0 0 0; font-size: 12px; color: #475569;">Valid for <strong>${expiryMinutes} minutes</strong> • Single use only</p>
      </div>
      <p style="font-size: 12px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 10px; margin: 12px 0;">
        <strong>Security Alert:</strong> Never share this OTP with anyone. New Utkal Finance staff will never call or message you asking for your OTP or password.
      </p>
      <p style="font-size: 12px; color: #64748b; margin-top: 14px;">
        If you did not request this reset, you can safely ignore this email.<br/>
        Regards,<br/><strong>New Utkal Finance Ltd. Security Team</strong>
      </p>
    </div>
  `;

  try {
    return await sendGmail({ to, subject, text, html });
  } catch (err) {
    console.error("Failed to send password reset OTP email:", err.message);
    return { delivered: false, mode: "smtp_error", reason: err.message };
  }
};

export const sendStaffWelcomeEmail = async ({
  to,
  fullName,
  employeeId,
  role,
  branchCode,
  branchName,
  designation,
  temporaryPassword,
}) => {
  if (!to || !String(to).trim()) {
    return { delivered: false, mode: "skipped", reason: "no_email_on_file" };
  }

  const safeName = escapeHtml(fullName || "Team Member");
  const safeEmpId = escapeHtml(employeeId || "—");
  const safeEmail = escapeHtml(to);
  const safePwd = escapeHtml(temporaryPassword);
  const roleLabel = String(role || "employee")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const branchText = branchCode
    ? `${branchName ? `${branchName} ` : ""}(${branchCode})`
    : branchName || "Head Office";
  const loginUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/login`;
  const subject = `Welcome to New Utkal Finance Ltd. CBS — Staff Credentials (${employeeId})`;

  const text = [
    `Dear ${fullName || "Team Member"},`,
    ``,
    `Your Core Banking System (CBS) staff account has been created.`,
    ``,
    `Employee ID: ${employeeId}`,
    `Role: ${roleLabel}`,
    designation ? `Designation: ${designation}` : null,
    `Assigned Branch: ${branchText}`,
    ``,
    `Login URL: ${loginUrl}`,
    `Login Email: ${to}`,
    `Temporary Password: ${temporaryPassword}`,
    ``,
    `SECURITY NOTICE: Please sign in and change your temporary password immediately from My Profile -> Change Password. Do not share your credentials with anyone.`,
    ``,
    `Regards,`,
    `New Utkal Finance Ltd. Administration`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.55;">
      <div style="border-bottom: 1px solid #e2e8f0; padding-bottom: 10px; margin-bottom: 14px;">
        <h2 style="color: #0b192c; margin: 0; font-size: 18px;">New Utkal Finance Ltd.</h2>
        <p style="margin: 2px 0 0 0; font-size: 12px; color: #64748b;">Core Banking System — Staff Onboarding</p>
      </div>
      <p style="margin: 0 0 8px 0;">Dear <strong>${safeName}</strong>,</p>
      <p style="margin: 0 0 14px 0;">Your Core Banking System (CBS) staff access has been provisioned. Below are your onboarding details and temporary login credentials:</p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 14px 0; font-size: 13px;">
        <p style="margin: 4px 0;"><strong>Employee ID:</strong> <span style="font-family: monospace;">${safeEmpId}</span></p>
        <p style="margin: 4px 0;"><strong>System Role:</strong> ${escapeHtml(roleLabel)}</p>
        ${designation ? `<p style="margin: 4px 0;"><strong>Designation:</strong> ${escapeHtml(designation)}</p>` : ""}
        <p style="margin: 4px 0;"><strong>Assigned Branch:</strong> ${escapeHtml(branchText)}</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 10px 0;" />
        <p style="margin: 4px 0;"><strong>Login URL:</strong> <a href="${escapeHtml(loginUrl)}">${escapeHtml(loginUrl)}</a></p>
        <p style="margin: 4px 0;"><strong>Login Email:</strong> ${safeEmail}</p>
        <p style="margin: 4px 0;"><strong>Temporary Password:</strong> <code style="font-size: 14px; background: #fef3c7; padding: 2px 6px; border-radius: 4px;">${safePwd}</code></p>
      </div>
      <p style="font-size: 12px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 10px; margin: 12px 0;">
        <strong>Security Notice:</strong> Please change this temporary password immediately after signing in via <strong>My Profile &rarr; Change Password</strong>. Never share your CBS password or OTP with anyone.
      </p>
      <p style="font-size: 12px; color: #64748b; margin-top: 14px;">
        Regards,<br/><strong>New Utkal Finance Ltd. Administration</strong>
      </p>
    </div>
  `;

  try {
    return await sendGmail({ to, subject, text, html });
  } catch (err) {
    console.error("Failed to send staff welcome email:", err.message);
    return { delivered: false, mode: "smtp_error", reason: err.message };
  }
};

export const sendProductNotificationEmail = async ({
  customer,
  eventKey,
  subject,
  badgeLabel,
  badgeBg = "#dbeafe",
  badgeColor = "#1e3a8a",
  title,
  summary,
  rows = [],
  footerNote = "If you have any questions or did not authorize this activity, please contact your home branch immediately.",
}) => {
  const eligibility = shouldSendCustomerEmail(customer, eventKey);
  if (!eligibility.allowed) {
    return {
      delivered: false,
      mode: "skipped",
      reason: eligibility.reason,
    };
  }

  const customerName = customer.fullName || "Valued Customer";
  const validRows = rows.filter(
    (r) => r && r.label && r.value !== undefined && r.value !== null && r.value !== ""
  );

  const text = [
    `Dear ${customerName},`,
    ``,
    summary,
    ``,
    ...validRows.map((r) => `${r.label}: ${r.value}`),
    ``,
    footerNote,
    ``,
    `Regards,`,
    `New Utkal Finance Ltd.`,
  ].join("\n");

  const tableRowsHtml = validRows
    .map((r) => {
      const borderStyle = r.divider ? "border-top: 1px solid #e2e8f0; padding-top: 8px;" : "";
      const valueStyle = [
        "padding: 4px 0;",
        borderStyle,
        "text-align: right;",
        r.mono ? "font-family: monospace;" : "",
        r.bold ? "font-weight: 700; color: #0f172a;" : "font-weight: 500; color: #1f2937;",
        r.color ? `color: ${r.color};` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const labelStyle = [
        "padding: 4px 0;",
        borderStyle,
        r.bold ? "color: #0f172a; font-weight: 600;" : "color: #475569;",
      ]
        .filter(Boolean)
        .join(" ");

      return `<tr><td style="${labelStyle}">${escapeHtml(r.label)}</td><td style="${valueStyle}">${escapeHtml(String(r.value))}</td></tr>`;
    })
    .join("");

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1f2937; max-width: 560px; line-height: 1.55;">
      <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 10px;">
        <h2 style="color: #0b192c; margin: 0; font-size: 18px;">New Utkal Finance Ltd.</h2>
        <span style="background: ${badgeBg}; color: ${badgeColor}; font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;">
          ${escapeHtml(badgeLabel)}
        </span>
      </div>
      <h3 style="margin: 0 0 10px 0; color: #0f172a; font-size: 15px;">${escapeHtml(title)}</h3>
      <p style="margin: 0 0 8px 0;">Dear <strong>${escapeHtml(customerName)}</strong>,</p>
      <p style="margin: 0 0 14px 0;">${escapeHtml(summary)}</p>
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 14px 0; font-size: 13px;">
        <table style="width: 100%; border-collapse: collapse;">
          ${tableRowsHtml}
        </table>
      </div>
      <p style="font-size: 12px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 10px; margin: 12px 0;">
        <strong>Security Notice:</strong> ${escapeHtml(footerNote)}
      </p>
      <p style="font-size: 12px; color: #64748b; margin-top: 14px;">
        This is an automated system-generated notification. Please do not reply.<br/>
        Regards,<br/><strong>New Utkal Finance Ltd.</strong>
      </p>
    </div>
  `;

  try {
    const result = await sendGmail({
      to: customer.email,
      subject,
      text,
      html,
    });
    return {
      ...result,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  } catch (err) {
    console.error(`Failed to send product ${eventKey} email:`, err.message);
    return {
      delivered: false,
      mode: "smtp_error",
      reason: err.message,
      mandatoryOverride: Boolean(eligibility.mandatoryOverride),
    };
  }
};
