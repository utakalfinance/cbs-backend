import FixedDeposit from "../models/FixedDeposit.js";
import Loan from "../models/Loan.js";
import LoanRepayment from "../models/LoanRepayment.js";
import RecurringDeposit from "../models/RecurringDeposit.js";
import { sendProductNotificationEmail } from "../utils/emailService.js";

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

const formatDateTimeIst = (value) => {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

const maskAccount = (accountNumber = "") => {
  const str = String(accountNumber || "").trim();
  if (!str || str.length <= 4) return "—";
  return `${"X".repeat(str.length - 4)}${str.slice(-4)}`;
};

const PAYMENT_MODE_LABELS = {
  cash: "Cash",
  account_debit: "Savings Account Debit",
  transfer: "Bank Transfer",
};

const LOAN_TYPE_LABELS = {
  personal: "Personal Loan",
  gold: "Gold Loan",
  business: "Business Loan",
  group: "Group Loan",
  vehicle: "Vehicle Loan",
  home: "Home Loan",
  loan_against_deposit: "Loan Against Deposit",
};

export const dispatchFdNotification = async ({ fdId, event }) => {
  if (!fdId) return null;

  const fd = await FixedDeposit.findById(fdId)
    .populate("customer", "fullName email communicationPreference customerCode")
    .populate("account", "accountNumber")
    .lean();

  if (!fd?.customer) return null;

  let payload;
  if (event === "fd_opened") {
    payload = {
      eventKey: "fd_opened",
      subject: `Fixed Deposit Opened (${fd.fdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "FD Opened",
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title: "Fixed Deposit Receipt Confirmation",
      summary: `Your Fixed Deposit (${fd.fdNumber}) of ${formatInrFromPaise(fd.principalPaise)} has been opened successfully.`,
      rows: [
        { label: "FD Number", value: fd.fdNumber, mono: true, bold: true },
        { label: "Receipt Number", value: fd.receiptNumber, mono: true },
        { label: "Principal Amount", value: formatInrFromPaise(fd.principalPaise), bold: true },
        { label: "Interest Rate", value: `${fd.interestRate}% p.a. (${fd.compoundingFrequency || "quarterly"})` },
        { label: "Tenure", value: `${fd.tenureMonths} months` },
        { label: "Opened On", value: formatDateIst(fd.openedAt) },
        { label: "Maturity Date", value: formatDateIst(fd.maturityDate), bold: true },
        {
          label: "Expected Maturity Value",
          value: formatInrFromPaise(fd.maturityAmountPaise),
          bold: true,
          divider: true,
          color: "#15803d",
        },
        { label: "Auto-Renew", value: fd.autoRenew ? "Enabled" : "Disabled" },
      ],
    };
  } else if (event === "fd_renewed") {
    payload = {
      eventKey: "fd_renewed",
      subject: `Fixed Deposit Renewed (${fd.fdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "FD Renewed",
      badgeBg: "#dbeafe",
      badgeColor: "#1e3a8a",
      title: "Fixed Deposit Renewal Confirmation",
      summary: `Your Fixed Deposit has been renewed under new FD number ${fd.fdNumber}.`,
      rows: [
        { label: "New FD Number", value: fd.fdNumber, mono: true, bold: true },
        { label: "New Receipt Number", value: fd.receiptNumber, mono: true },
        { label: "Renewed Principal", value: formatInrFromPaise(fd.principalPaise), bold: true },
        { label: "Interest Rate", value: `${fd.interestRate}% p.a.` },
        { label: "Tenure", value: `${fd.tenureMonths} months` },
        { label: "New Maturity Date", value: formatDateIst(fd.maturityDate), bold: true },
        {
          label: "Expected Maturity Value",
          value: formatInrFromPaise(fd.maturityAmountPaise),
          bold: true,
          divider: true,
          color: "#15803d",
        },
      ],
    };
  } else if (event === "fd_closed") {
    const isMatured = fd.status === "matured";
    payload = {
      eventKey: "fd_closed",
      subject: `Fixed Deposit ${isMatured ? "Matured & Settled" : "Closed"} (${fd.fdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: isMatured ? "Matured" : "Premature Closure",
      badgeBg: isMatured ? "#dcfce7" : "#fef3c7",
      badgeColor: isMatured ? "#15803d" : "#92400e",
      title: isMatured
        ? "Fixed Deposit Maturity Settlement"
        : "Fixed Deposit Premature Closure Confirmation",
      summary: `Your Fixed Deposit (${fd.fdNumber}) has been ${isMatured ? "settled at maturity" : "closed prematurely"}.`,
      rows: [
        { label: "FD Number", value: fd.fdNumber, mono: true, bold: true },
        { label: "Original Principal", value: formatInrFromPaise(fd.principalPaise) },
        {
          label: "Total Payout Amount",
          value: formatInrFromPaise(fd.payoutAmountPaise),
          bold: true,
          divider: true,
          color: "#15803d",
        },
        fd.penaltyRateApplied
          ? { label: "Premature Penalty Applied", value: `${fd.penaltyRateApplied}%` }
          : null,
        { label: "Settled On (IST)", value: formatDateTimeIst(fd.closedAt || new Date()) },
      ],
    };
  } else {
    return null;
  }

  const result = await sendProductNotificationEmail({
    customer: fd.customer,
    ...payload,
  });

  console.log(
    `[product-alert] event=${event} ref=${fd.fdNumber} to=${fd.customer.email || "none"} delivered=${Boolean(result?.delivered)} mode=${result?.mode || "unknown"}`
  );
  return result;
};

export const dispatchRdNotification = async ({
  rdId,
  event,
  installmentNumber,
  paymentMode = "cash",
}) => {
  if (!rdId) return null;

  const rd = await RecurringDeposit.findById(rdId)
    .populate("customer", "fullName email communicationPreference customerCode")
    .lean();

  if (!rd?.customer) return null;

  const paidCount = (rd.installments || []).filter((i) => i.status === "paid").length;
  const nextPending = (rd.installments || []).find((i) => i.status !== "paid");
  const totalDepositedPaise = paidCount * (rd.monthlyInstallmentPaise || 0);

  let payload;
  if (event === "rd_opened") {
    payload = {
      eventKey: "rd_opened",
      subject: `Recurring Deposit Opened (${rd.rdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "RD Opened",
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title: "Recurring Deposit Confirmation",
      summary: `Your Recurring Deposit (${rd.rdNumber}) with a monthly installment of ${formatInrFromPaise(rd.monthlyInstallmentPaise)} is now active.`,
      rows: [
        { label: "RD Number", value: rd.rdNumber, mono: true, bold: true },
        { label: "Receipt Number", value: rd.receiptNumber, mono: true },
        { label: "Monthly Installment", value: formatInrFromPaise(rd.monthlyInstallmentPaise), bold: true },
        { label: "Interest Rate", value: `${rd.interestRate}% p.a.` },
        { label: "Tenure", value: `${rd.tenureMonths} months` },
        { label: "Opened On", value: formatDateIst(rd.openedAt) },
        { label: "Maturity Date", value: formatDateIst(rd.maturityDate), bold: true },
        {
          label: "Expected Maturity Value",
          value: formatInrFromPaise(rd.maturityAmountPaise),
          bold: true,
          divider: true,
          color: "#15803d",
        },
        nextPending ? { label: "Next Installment Due", value: formatDateIst(nextPending.dueDate) } : null,
      ],
    };
  } else if (event === "rd_installment_paid") {
    const inst = (rd.installments || []).find(
      (i) => i.installmentNumber === Number(installmentNumber)
    );
    const amountPaise = inst?.amountPaise || rd.monthlyInstallmentPaise || 0;
    payload = {
      eventKey: "rd_installment_paid",
      subject: `RD Installment #${installmentNumber} Paid (${rd.rdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "Installment Paid",
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title: "Recurring Deposit Installment Receipt",
      summary: `Installment #${installmentNumber} of ${rd.tenureMonths} for your Recurring Deposit (${rd.rdNumber}) has been received.`,
      rows: [
        { label: "RD Number", value: rd.rdNumber, mono: true, bold: true },
        inst?.receiptNumber
          ? { label: "Receipt Number", value: inst.receiptNumber, mono: true }
          : null,
        { label: "Installment", value: `#${installmentNumber} of ${rd.tenureMonths}` },
        { label: "Amount Paid", value: formatInrFromPaise(amountPaise), bold: true, color: "#15803d" },
        { label: "Payment Mode", value: PAYMENT_MODE_LABELS[paymentMode] || "Cash / Counter" },
        { label: "Installments Paid", value: `${paidCount} / ${rd.tenureMonths}`, divider: true },
        { label: "Total Deposited", value: formatInrFromPaise(totalDepositedPaise), bold: true },
        {
          label: "Next Due Date",
          value: nextPending ? formatDateIst(nextPending.dueDate) : "All installments paid",
        },
        { label: "Paid On (IST)", value: formatDateTimeIst(inst?.paidAt || new Date()) },
      ],
    };
  } else if (event === "rd_closed") {
    const isMatured = rd.status === "matured";
    payload = {
      eventKey: "rd_closed",
      subject: `Recurring Deposit ${isMatured ? "Matured & Settled" : "Closed"} (${rd.rdNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: isMatured ? "Matured" : "Closed",
      badgeBg: isMatured ? "#dcfce7" : "#fef3c7",
      badgeColor: isMatured ? "#15803d" : "#92400e",
      title: isMatured
        ? "Recurring Deposit Maturity Settlement"
        : "Recurring Deposit Closure Confirmation",
      summary: `Your Recurring Deposit (${rd.rdNumber}) has been ${isMatured ? "settled at maturity" : "closed"}.`,
      rows: [
        { label: "RD Number", value: rd.rdNumber, mono: true, bold: true },
        { label: "Installments Paid", value: `${paidCount} / ${rd.tenureMonths}` },
        { label: "Total Deposited", value: formatInrFromPaise(totalDepositedPaise) },
        {
          label: "Net Payout Amount",
          value: formatInrFromPaise(rd.payoutAmountPaise),
          bold: true,
          divider: true,
          color: "#15803d",
        },
        { label: "Closed On (IST)", value: formatDateTimeIst(rd.closedAt || new Date()) },
      ],
    };
  } else {
    return null;
  }

  const result = await sendProductNotificationEmail({
    customer: rd.customer,
    ...payload,
  });

  console.log(
    `[product-alert] event=${event} ref=${rd.rdNumber} to=${rd.customer.email || "none"} delivered=${Boolean(result?.delivered)} mode=${result?.mode || "unknown"}`
  );
  return result;
};

export const dispatchLoanNotification = async ({
  loanId,
  event,
  repaymentId = null,
}) => {
  if (!loanId) return null;

  const loan = await Loan.findById(loanId)
    .populate("customer", "fullName email communicationPreference customerCode")
    .populate("disbursementAccount", "accountNumber")
    .lean();

  if (!loan?.customer) return null;

  const loanTypeLabel =
    LOAN_TYPE_LABELS[loan.loanType] ||
    String(loan.loanType || "Loan").replaceAll("_", " ");
  const firstDue = loan.emiSchedule?.[0]?.dueDate || null;
  const nextPendingEmi = (loan.emiSchedule || []).find((e) => e.status !== "paid");

  let payload;
  if (event === "loan_approved") {
    payload = {
      eventKey: "loan_approved",
      subject: `Loan Application Approved (${loan.loanNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "Approved",
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title: "Loan Sanction Confirmation",
      summary: `Your ${loanTypeLabel} application (${loan.loanNumber}) for ${formatInrFromPaise(loan.principalPaise)} has been approved.`,
      rows: [
        { label: "Loan Number", value: loan.loanNumber, mono: true, bold: true },
        { label: "Loan Type", value: loanTypeLabel },
        { label: "Sanctioned Amount", value: formatInrFromPaise(loan.principalPaise), bold: true },
        { label: "Interest Rate", value: `${loan.interestRate}% p.a.` },
        { label: "Tenure", value: `${loan.tenureMonths} months (${loan.repaymentFrequency || "monthly"})` },
        { label: "Scheduled EMI", value: formatInrFromPaise(loan.emiPaise), bold: true, divider: true },
        { label: "Approved On (IST)", value: formatDateTimeIst(loan.approvedAt || new Date()) },
      ],
    };
  } else if (event === "loan_rejected") {
    payload = {
      eventKey: "loan_rejected",
      subject: `Loan Application Update (${loan.loanNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "Not Approved",
      badgeBg: "#fee2e2",
      badgeColor: "#b91c1c",
      title: "Loan Application Status Update",
      summary: `We regret to inform you that your ${loanTypeLabel} application (${loan.loanNumber}) could not be approved at this time.`,
      rows: [
        { label: "Loan Number", value: loan.loanNumber, mono: true, bold: true },
        { label: "Loan Type", value: loanTypeLabel },
        { label: "Requested Amount", value: formatInrFromPaise(loan.principalPaise) },
        loan.rejectionReason
          ? { label: "Remarks", value: loan.rejectionReason }
          : null,
        { label: "Updated On (IST)", value: formatDateTimeIst(loan.rejectedAt || new Date()) },
      ],
    };
  } else if (event === "loan_disbursed") {
    const disAccount = loan.disbursementAccount?.accountNumber
      ? `Account ${maskAccount(loan.disbursementAccount.accountNumber)}`
      : "Cash / Counter Payout";
    payload = {
      eventKey: "loan_disbursed",
      subject: `Loan Disbursed (${loan.loanNumber}) — New Utkal Finance Ltd.`,
      badgeLabel: "Disbursed",
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title: "Loan Disbursement Confirmation",
      summary: `Your ${loanTypeLabel} (${loan.loanNumber}) of ${formatInrFromPaise(loan.principalPaise)} has been disbursed.`,
      rows: [
        { label: "Loan Number", value: loan.loanNumber, mono: true, bold: true },
        { label: "Loan Type", value: loanTypeLabel },
        { label: "Disbursed Amount", value: formatInrFromPaise(loan.principalPaise), bold: true, color: "#15803d" },
        loan.processingFeePaise > 0
          ? { label: "Processing Fee", value: formatInrFromPaise(loan.processingFeePaise) }
          : null,
        { label: "Disbursement Mode", value: disAccount },
        { label: "EMI Amount", value: formatInrFromPaise(loan.emiPaise), bold: true, divider: true },
        firstDue ? { label: "First EMI Due Date", value: formatDateIst(firstDue) } : null,
        { label: "Disbursed On (IST)", value: formatDateTimeIst(loan.disbursedAt || new Date()) },
      ],
    };
  } else if (
    event === "loan_emi_paid" ||
    event === "loan_prepayment" ||
    event === "loan_foreclosed"
  ) {
    const repayment = repaymentId
      ? await LoanRepayment.findById(repaymentId).lean()
      : null;

    const isClosed = loan.status === "closed" || event === "loan_foreclosed";
    const isPrepay = event === "loan_prepayment";
    const modeLabel =
      PAYMENT_MODE_LABELS[repayment?.paymentMode] ||
      (repayment?.paymentMode ? String(repayment.paymentMode) : "Cash / Counter");

    const title = isClosed
      ? "Loan Closure & Final Payment Receipt"
      : isPrepay
        ? "Loan Part-Prepayment Receipt"
        : "Loan EMI Payment Receipt";

    const badgeLabel = isClosed
      ? "Loan Closed"
      : isPrepay
        ? "Part-Prepayment"
        : "EMI Paid";

    const subject = isClosed
      ? `Loan Closed & Final Receipt (${loan.loanNumber}) — New Utkal Finance Ltd.`
      : isPrepay
        ? `Loan Part-Prepayment Receipt (${loan.loanNumber}) — New Utkal Finance Ltd.`
        : `Loan EMI Payment Receipt (${loan.loanNumber}) — New Utkal Finance Ltd.`;

    const paidAmtText = repayment
      ? formatInrFromPaise(repayment.amountPaise)
      : formatInrFromPaise(loan.emiPaise);

    payload = {
      eventKey: event,
      subject,
      badgeLabel,
      badgeBg: "#dcfce7",
      badgeColor: "#15803d",
      title,
      summary: isClosed
        ? `Your ${loanTypeLabel} (${loan.loanNumber}) has been fully settled and closed.`
        : `We have received your payment of ${paidAmtText} towards your ${loanTypeLabel} (${loan.loanNumber}).`,
      rows: [
        { label: "Loan Number", value: loan.loanNumber, mono: true, bold: true },
        repayment?.receiptNumber
          ? { label: "Receipt Number", value: repayment.receiptNumber, mono: true }
          : null,
        repayment?.installmentNumber
          ? { label: "EMI Installment", value: `#${repayment.installmentNumber}` }
          : null,
        { label: "Total Amount Paid", value: paidAmtText, bold: true, color: "#15803d" },
        repayment?.principalPaidPaise > 0
          ? { label: "Principal Component", value: formatInrFromPaise(repayment.principalPaidPaise) }
          : null,
        repayment?.interestPaidPaise > 0
          ? { label: "Interest Component", value: formatInrFromPaise(repayment.interestPaidPaise) }
          : null,
        repayment?.penaltyPaidPaise > 0
          ? { label: "Late Penalty", value: formatInrFromPaise(repayment.penaltyPaidPaise) }
          : null,
        repayment?.feePaidPaise > 0
          ? { label: "Foreclosure Fee", value: formatInrFromPaise(repayment.feePaidPaise) }
          : null,
        { label: "Payment Mode", value: modeLabel },
        {
          label: "Remaining Principal",
          value: formatInrFromPaise(loan.outstandingPrincipalPaise || 0),
          bold: true,
          divider: true,
        },
        !isClosed && nextPendingEmi
          ? { label: "Next EMI Due Date", value: formatDateIst(nextPendingEmi.dueDate) }
          : { label: "Loan Status", value: isClosed ? "Closed (Zero Balance)" : "Active" },
        { label: "Paid On (IST)", value: formatDateTimeIst(repayment?.createdAt || new Date()) },
      ],
    };
  } else {
    return null;
  }

  const result = await sendProductNotificationEmail({
    customer: loan.customer,
    ...payload,
  });

  console.log(
    `[product-alert] event=${event} ref=${loan.loanNumber} to=${loan.customer.email || "none"} delivered=${Boolean(result?.delivered)} mode=${result?.mode || "unknown"}`
  );
  return result;
};

export const notifyFdEvent = (params) => {
  setImmediate(() => {
    void dispatchFdNotification(params).catch((err) => {
      console.error(`FD notification failed (${params?.event}):`, err.message);
    });
  });
};

export const notifyRdEvent = (params) => {
  setImmediate(() => {
    void dispatchRdNotification(params).catch((err) => {
      console.error(`RD notification failed (${params?.event}):`, err.message);
    });
  });
};

export const notifyLoanEvent = (params) => {
  setImmediate(() => {
    void dispatchLoanNotification(params).catch((err) => {
      console.error(`Loan notification failed (${params?.event}):`, err.message);
    });
  });
};
