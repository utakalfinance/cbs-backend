import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import { sendProductNotificationEmail } from "../utils/emailService.js";

export const REMINDER_LEAD_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const formatInrFromPaise = (paise = 0) => {
  const rupees = Number(paise || 0) / 100;
  return `₹${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const formatDateIst = (value) => {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

const istDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Converts a Date into an integer UTC day index representing its IST calendar date,
 * ensuring exact calendar-day differences independent of server timezone or clock hour.
 */
export const getIstDayIndex = (value) => {
  const parts = istDateFmt.formatToParts(new Date(value));
  const y = Number(parts.find((p) => p.type === "year")?.value || 1970);
  const m = Number(parts.find((p) => p.type === "month")?.value || 1);
  const d = Number(parts.find((p) => p.type === "day")?.value || 1);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
};

export const daysUntilDueIst = (targetDate, asOfDate = new Date()) =>
  getIstDayIndex(targetDate) - getIstDayIndex(asOfDate);

const formatDaysNote = (diffDays) => {
  if (diffDays <= 0) return "Due today";
  if (diffDays === 1) return "Due tomorrow (in 1 day)";
  return `Due in ${diffDays} days`;
};

const shouldMarkReminderHandled = (result) =>
  Boolean(result?.delivered) || result?.mode === "skipped";

const LOAN_TYPE_LABELS = {
  personal: "Personal Loan",
  gold: "Gold Loan",
  business: "Business Loan",
  group: "Group Loan",
  vehicle: "Vehicle Loan",
  home: "Home Loan",
  loan_against_deposit: "Loan Against Deposit",
};

const processLoanEmiReminders = async ({ now, windowEnd }) => {
  let sent = 0;
  let skipped = 0;

  const loans = await Loan.find({
    status: "disbursed",
    emiSchedule: {
      $elemMatch: {
        status: "pending",
        reminderSentAt: null,
        dueDate: { $lte: windowEnd },
      },
    },
  })
    .populate("customer", "fullName email communicationPreference customerCode")
    .select(
      "loanNumber loanType customer emiSchedule autoDebitEnabled tenureMonths"
    )
    .lean();

  for (const loan of loans) {
    if (!loan.customer) continue;

    const upcomingInst = (loan.emiSchedule || []).find((inst) => {
      if (inst.status !== "pending" || inst.reminderSentAt) return false;
      const diff = daysUntilDueIst(inst.dueDate, now);
      return diff >= 0 && diff <= REMINDER_LEAD_DAYS;
    });

    if (!upcomingInst) continue;

    const diff = daysUntilDueIst(upcomingInst.dueDate, now);
    const loanTypeLabel =
      LOAN_TYPE_LABELS[loan.loanType] ||
      String(loan.loanType || "Loan").replaceAll("_", " ");
    const remainingDuePaise = Math.max(
      0,
      (upcomingInst.emiPaise || 0) - (upcomingInst.paidAmountPaise || 0)
    );

    const footerNote = loan.autoDebitEnabled
      ? "Standing Instruction (SI) Auto-Debit is enabled on your linked account. Please ensure sufficient balance before the due date."
      : "Please make your EMI payment on or before the due date at your branch or via Daily Collection to avoid late payment charges.";

    const result = await sendProductNotificationEmail({
      customer: loan.customer,
      eventKey: "reminder_loan_emi",
      subject: `Friendly Reminder: Loan EMI #${upcomingInst.installmentNumber} due on ${formatDateIst(upcomingInst.dueDate)} (${loan.loanNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "EMI Due Reminder",
      badgeBg: "#fef3c7",
      badgeColor: "#92400e",
      title: `Upcoming Loan EMI Reminder (${formatDaysNote(diff)})`,
      summary: `This is a friendly reminder that EMI #${upcomingInst.installmentNumber} of ${formatInrFromPaise(remainingDuePaise)} for your ${loanTypeLabel} (${loan.loanNumber}) is due on ${formatDateIst(upcomingInst.dueDate)}.`,
      rows: [
        { label: "Loan Number", value: loan.loanNumber, mono: true, bold: true },
        { label: "Loan Type", value: loanTypeLabel },
        {
          label: "Installment",
          value: `#${upcomingInst.installmentNumber} of ${loan.emiSchedule?.length || loan.tenureMonths}`,
        },
        {
          label: "EMI Amount Due",
          value: formatInrFromPaise(remainingDuePaise),
          bold: true,
          color: "#92400e",
        },
        { label: "Due Date", value: formatDateIst(upcomingInst.dueDate), bold: true, divider: true },
        {
          label: "Auto-Debit (SI)",
          value: loan.autoDebitEnabled ? "Enabled (Linked Account)" : "Not Enabled (Manual Payment)",
        },
      ],
      footerNote,
    });

    if (shouldMarkReminderHandled(result)) {
      await Loan.updateOne(
        {
          _id: loan._id,
          "emiSchedule.installmentNumber": upcomingInst.installmentNumber,
          "emiSchedule.reminderSentAt": null,
        },
        { $set: { "emiSchedule.$.reminderSentAt": now } }
      );
      if (result.delivered) {
        sent += 1;
        console.log(
          `[due-reminder] type=loan_emi ref=${loan.loanNumber}#${upcomingInst.installmentNumber} to=${loan.customer.email} due=${formatDateIst(upcomingInst.dueDate)}`
        );
      } else {
        skipped += 1;
      }
    }
  }

  return { sent, skipped };
};

const processRdInstallmentReminders = async ({ now, windowEnd }) => {
  let sent = 0;
  let skipped = 0;

  const rds = await RecurringDeposit.find({
    status: "active",
    installments: {
      $elemMatch: {
        status: "pending",
        reminderSentAt: null,
        dueDate: { $lte: windowEnd },
      },
    },
  })
    .populate("customer", "fullName email communicationPreference customerCode")
    .select("rdNumber customer monthlyInstallmentPaise tenureMonths installments")
    .lean();

  for (const rd of rds) {
    if (!rd.customer) continue;

    const upcomingInst = (rd.installments || []).find((inst) => {
      if (inst.status !== "pending" || inst.reminderSentAt) return false;
      const diff = daysUntilDueIst(inst.dueDate, now);
      return diff >= 0 && diff <= REMINDER_LEAD_DAYS;
    });

    if (!upcomingInst) continue;

    const diff = daysUntilDueIst(upcomingInst.dueDate, now);
    const paidCount = (rd.installments || []).filter(
      (i) => i.status === "paid"
    ).length;
    const dueAmountPaise =
      upcomingInst.amountPaise || rd.monthlyInstallmentPaise || 0;

    const result = await sendProductNotificationEmail({
      customer: rd.customer,
      eventKey: "reminder_rd_installment",
      subject: `Friendly Reminder: RD Installment #${upcomingInst.installmentNumber} due on ${formatDateIst(upcomingInst.dueDate)} (${rd.rdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "RD Due Reminder",
      badgeBg: "#fef3c7",
      badgeColor: "#92400e",
      title: `Upcoming RD Installment Reminder (${formatDaysNote(diff)})`,
      summary: `This is a friendly reminder that installment #${upcomingInst.installmentNumber} of ${formatInrFromPaise(dueAmountPaise)} for your Recurring Deposit (${rd.rdNumber}) is due on ${formatDateIst(upcomingInst.dueDate)}.`,
      rows: [
        { label: "RD Number", value: rd.rdNumber, mono: true, bold: true },
        {
          label: "Installment",
          value: `#${upcomingInst.installmentNumber} of ${rd.tenureMonths}`,
        },
        {
          label: "Installment Amount",
          value: formatInrFromPaise(dueAmountPaise),
          bold: true,
          color: "#92400e",
        },
        { label: "Due Date", value: formatDateIst(upcomingInst.dueDate), bold: true, divider: true },
        {
          label: "Completed So Far",
          value: `${paidCount} / ${rd.tenureMonths} installments`,
        },
      ],
      footerNote:
        "Please pay your RD installment on or before the due date via your branch counter, linked account, or associate field collection to keep your maturity earnings on track.",
    });

    if (shouldMarkReminderHandled(result)) {
      await RecurringDeposit.updateOne(
        {
          _id: rd._id,
          "installments.installmentNumber": upcomingInst.installmentNumber,
          "installments.reminderSentAt": null,
        },
        { $set: { "installments.$.reminderSentAt": now } }
      );
      if (result.delivered) {
        sent += 1;
        console.log(
          `[due-reminder] type=rd_installment ref=${rd.rdNumber}#${upcomingInst.installmentNumber} to=${rd.customer.email} due=${formatDateIst(upcomingInst.dueDate)}`
        );
      } else {
        skipped += 1;
      }
    }
  }

  return { sent, skipped };
};

const processFdMaturityReminders = async ({ now, windowEnd }) => {
  let sent = 0;
  let skipped = 0;

  const fds = await FixedDeposit.find({
    status: "active",
    maturityReminderSentAt: null,
    maturityDate: { $lte: windowEnd },
  })
    .populate("customer", "fullName email communicationPreference customerCode")
    .select(
      "fdNumber customer principalPaise interestRate tenureMonths maturityDate maturityAmountPaise autoRenew"
    )
    .lean();

  for (const fd of fds) {
    if (!fd.customer) continue;

    const diff = daysUntilDueIst(fd.maturityDate, now);
    if (diff < 0 || diff > REMINDER_LEAD_DAYS) continue;

    const autoRenewNote = fd.autoRenew
      ? "Auto-Renew is enabled for this deposit. It will renew automatically at maturity unless you request closure before the maturity date."
      : "Auto-Renew is disabled. Please visit your home branch or contact your relationship officer to renew or settle this Fixed Deposit at maturity.";

    const result = await sendProductNotificationEmail({
      customer: fd.customer,
      eventKey: "reminder_fd_maturity",
      subject: `Fixed Deposit Maturity Notice: ${fd.fdNumber} matures on ${formatDateIst(fd.maturityDate)} — New Utkal Finance Ltd.`,
      badgeLabel: "FD Maturing Soon",
      badgeBg: "#dbeafe",
      badgeColor: "#1e3a8a",
      title: `Fixed Deposit Maturity Notice (${diff <= 0 ? "Matures today" : `Matures in ${diff} day${diff === 1 ? "" : "s"}`})`,
      summary: `Your Fixed Deposit (${fd.fdNumber}) of ${formatInrFromPaise(fd.principalPaise)} is scheduled to mature on ${formatDateIst(fd.maturityDate)}.`,
      rows: [
        { label: "FD Number", value: fd.fdNumber, mono: true, bold: true },
        { label: "Principal Amount", value: formatInrFromPaise(fd.principalPaise) },
        { label: "Interest Rate", value: `${fd.interestRate}% p.a.` },
        { label: "Tenure", value: `${fd.tenureMonths} months` },
        { label: "Maturity Date", value: formatDateIst(fd.maturityDate), bold: true, divider: true },
        {
          label: "Expected Maturity Value",
          value: formatInrFromPaise(fd.maturityAmountPaise),
          bold: true,
          color: "#15803d",
        },
        {
          label: "Auto-Renew Setting",
          value: fd.autoRenew ? "Enabled (Auto-Renewal)" : "Disabled (Manual Instruction)",
        },
      ],
      footerNote: autoRenewNote,
    });

    if (shouldMarkReminderHandled(result)) {
      await FixedDeposit.updateOne(
        { _id: fd._id, maturityReminderSentAt: null },
        { $set: { maturityReminderSentAt: now } }
      );
      if (result.delivered) {
        sent += 1;
        console.log(
          `[due-reminder] type=fd_maturity ref=${fd.fdNumber} to=${fd.customer.email} due=${formatDateIst(fd.maturityDate)}`
        );
      } else {
        skipped += 1;
      }
    }
  }

  return { sent, skipped };
};

/**
 * Runs 3-day advance reminder notifications for:
 *  - Upcoming Loan EMIs
 *  - Upcoming RD Installments
 *  - Upcoming FD Maturities
 * Safe and idempotent across repeated EOD runs via per-item reminderSentAt timestamps.
 */
export const runDueReminderEodJob = async ({ asOfDate = new Date() } = {}) => {
  const now = new Date(asOfDate);
  // Pad by +1 full day on the Mongo query upper bound to accommodate IST offset,
  // then filter strictly by IST calendar day difference (0..3 days).
  const windowEnd = new Date(now.getTime() + (REMINDER_LEAD_DAYS + 1) * DAY_MS);

  const [loanRes, rdRes, fdRes] = await Promise.all([
    processLoanEmiReminders({ now, windowEnd }),
    processRdInstallmentReminders({ now, windowEnd }),
    processFdMaturityReminders({ now, windowEnd }),
  ]);

  return {
    loanEmiSent: loanRes.sent,
    rdInstallmentSent: rdRes.sent,
    fdMaturitySent: fdRes.sent,
    totalSent: loanRes.sent + rdRes.sent + fdRes.sent,
    skipped: loanRes.skipped + rdRes.skipped + fdRes.skipped,
  };
};
