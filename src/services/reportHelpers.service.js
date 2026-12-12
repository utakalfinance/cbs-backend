import { LedgerError } from "./ledger.service.js";
import { paiseToRupees } from "../utils/money.js";

export const buildDateRange = (fromDate, toDate) => {
  if (!fromDate && !toDate) return null;

  const range = {};
  if (fromDate) {
    const start = new Date(fromDate);
    if (Number.isNaN(start.getTime())) {
      throw new LedgerError("Invalid fromDate filter", 400);
    }
    start.setUTCHours(0, 0, 0, 0);
    range.$gte = start;
  }

  if (toDate) {
    const end = new Date(toDate);
    if (Number.isNaN(end.getTime())) {
      throw new LedgerError("Invalid toDate filter", 400);
    }
    end.setUTCHours(23, 59, 59, 999);
    range.$lte = end;
  }

  if (range.$gte && range.$lte && range.$gte > range.$lte) {
    throw new LedgerError("fromDate cannot be after toDate", 400);
  }

  return range;
};

export const toMoneyPair = (paise = 0) => ({
  paise,
  rupees: paiseToRupees(paise),
});

export const round4 = (val) => Math.round((Number(val) || 0) * 10000) / 10000;
