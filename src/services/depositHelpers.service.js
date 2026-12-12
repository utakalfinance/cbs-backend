import Deposit from "../models/Deposit.js";
import Transaction from "../models/Transaction.js";
import { LedgerError, postTransactionToLedger } from "./ledger.service.js";
import { generateTransactionReference } from "../utils/generateTransactionReference.js";

export const MODE_TO_DEPOSIT_TYPE = {
  cash: "cash_deposit",
  cheque: "cheque_deposit",
  transfer: "transfer_deposit",
};

export const DEPOSIT_POPULATE = [
  {
    path: "account",
    select: "accountNumber accountType status currency branch customer savingsProduct",
    populate: [
      { path: "branch", select: "branchCode branchName ifscCode" },
      {
        path: "customer",
        select: "customerCode fullName phone email taxIdType panMasked kycStatus",
      },
      { path: "savingsProduct", select: "productCode productName schemeCategory" },
    ],
  },
  {
    path: "customer",
    select: "customerCode fullName phone email taxIdType panMasked kycStatus",
  },
  { path: "initiatedBy", select: "name employeeId" },
  { path: "verifiedBy", select: "name employeeId" },
  { path: "approvedBy", select: "name employeeId" },
  { path: "rejectedBy", select: "name employeeId" },
  { path: "reversedBy", select: "name employeeId" },
  { path: "reversalRequestedBy", select: "name employeeId" },
  { path: "clearedBy", select: "name employeeId" },
  { path: "bouncedBy", select: "name employeeId" },
  {
    path: "transaction",
    select: "referenceNumber status ledgerPosted channel utrNumber valueDate",
  },
  { path: "reversalTransaction", select: "referenceNumber status ledgerPosted" },
];

export const normalizeDepositDoc = (doc) => {
  if (!doc) return doc;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  if (!obj.customer && obj.account?.customer) {
    obj.customer = obj.account.customer;
  }
  return obj;
};

export const populateDepositById = async (id) => {
  const doc = await Deposit.findById(id).populate(DEPOSIT_POPULATE);
  return normalizeDepositDoc(doc);
};

export const parseAndValidateChequeDate = (chequeDate, paymentMode) => {
  if (!chequeDate) return null;
  const parsedChequeDate = new Date(chequeDate);
  if (Number.isNaN(parsedChequeDate.getTime())) {
    throw new LedgerError("Please provide a valid cheque date", 400);
  }
  if (paymentMode === "cheque") {
    const staleCutoff = new Date();
    staleCutoff.setMonth(staleCutoff.getMonth() - 3);
    staleCutoff.setHours(0, 0, 0, 0);
    if (parsedChequeDate < staleCutoff) {
      throw new LedgerError(
        "Stale cheque: cheque date cannot be older than 3 months.",
        400
      );
    }
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    if (parsedChequeDate > endOfToday) {
      throw new LedgerError(
        "Post-dated cheques cannot be accepted for immediate clearing.",
        400
      );
    }
  }
  return parsedChequeDate;
};

export const parseCashDenominations = (
  cashDenominations,
  amountPaise,
  amountLabel = "deposit amount"
) => {
  if (!Array.isArray(cashDenominations) || cashDenominations.length === 0) {
    return [];
  }
  const normalizedDenominations = [];
  let tallyPaise = 0;
  for (const item of cashDenominations) {
    const denom = Number(item?.denomination);
    const cnt = Number(item?.count);
    if (!Number.isInteger(denom) || denom <= 0 || !Number.isInteger(cnt) || cnt < 0) {
      throw new LedgerError(
        "Cash denomination entries must contain positive notes and non-negative integer counts.",
        400
      );
    }
    if (cnt > 0) {
      normalizedDenominations.push({ denomination: denom, count: cnt });
      tallyPaise += denom * cnt * 100;
    }
  }
  if (normalizedDenominations.length > 0 && tallyPaise !== amountPaise) {
    throw new LedgerError(
      `Cash denomination tally (₹${(tallyPaise / 100).toFixed(2)}) does not match ${amountLabel} (₹${(amountPaise / 100).toFixed(2)}).`,
      400
    );
  }
  return normalizedDenominations;
};

export const resolveCashPanDeclaration = ({
  amountPaise,
  custPanMasked,
  panDeclaration,
  panReference,
}) => {
  if (amountPaise < 5000000) {
    return { resolvedPanDeclaration: "not_required", resolvedPanRef: "" };
  }
  if (panDeclaration === "form_60") {
    return { resolvedPanDeclaration: "form_60", resolvedPanRef: "FORM-60" };
  }
  if (panDeclaration === "pan_provided") {
    const cleanPan = String(panReference || "").trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
      throw new LedgerError(
        "Valid 10-character PAN (e.g. ABCDE1234F) is required when declaring PAN on the slip.",
        400
      );
    }
    return {
      resolvedPanDeclaration: "pan_provided",
      resolvedPanRef: `${cleanPan.slice(0, 5)}****${cleanPan.slice(-1)}`,
    };
  }
  if (custPanMasked) {
    return { resolvedPanDeclaration: "pan_on_file", resolvedPanRef: custPanMasked };
  }
  throw new LedgerError(
    "Income Tax Rule 114B: Cash deposits of ₹50,000 or more require verified Customer PAN on file, valid PAN entry, or Form 60 declaration.",
    400
  );
};

export const postDepositContraTransaction = async ({
  deposit,
  reversalTxId,
  channel,
  settlementGlCode,
  counterpartyLabel,
  description,
  initiatedBy,
  approvedBy,
  skipMinBalance,
  now,
  session,
}) => {
  const [reversalTx] = await Transaction.create(
    [
      {
        _id: reversalTxId,
        referenceNumber: generateTransactionReference(),
        transactionType: "withdrawal",
        category: "reversal",
        channel,
        settlementGlCode,
        counterpartyLabel,
        valueDate: now,
        fromAccount: deposit.account,
        toAccount: null,
        amount: deposit.amount,
        amountPaise: deposit.amountPaise,
        currency: deposit.currency,
        description,
        status: "approved",
        initiatedBy,
        approvedBy,
        approvedAt: now,
        ledgerPosted: true,
        ledgerPostedAt: now,
      },
    ],
    { session }
  );

  await postTransactionToLedger({
    transaction: reversalTx,
    postedBy: approvedBy,
    skipMinBalance,
    session,
  });

  if (deposit.transaction) {
    await Transaction.findByIdAndUpdate(
      deposit.transaction,
      { $set: { status: "reversed" } },
      { session }
    );
  }
};
