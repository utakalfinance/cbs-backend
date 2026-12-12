const RUPEE_PATTERN = /^\d+(\.\d{1,2})?$/;

/**
 * Converts a positive rupee value (number or string with at most 2 decimals)
 * into an integer number of paise without floating-point rounding drift.
 */
export const rupeesToPaise = (value) => {
  if (value === undefined || value === null || typeof value === "boolean") {
    throw new Error("Enter a valid transaction amount");
  }

  let normalized;

  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error("Enter a valid transaction amount");
    }
    normalized = value.toString();
  } else if (typeof value === "string") {
    normalized = value.trim();
    if (!normalized) {
      throw new Error("Enter a valid transaction amount");
    }
  } else {
    throw new Error("Enter a valid transaction amount");
  }

  if (!RUPEE_PATTERN.test(normalized)) {
    throw new Error(
      "Amount must be a positive number with at most 2 decimal places"
    );
  }

  const [whole, frac = ""] = normalized.split(".");
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, "0"));

  if (!Number.isSafeInteger(paise) || paise < 1) {
    throw new Error("Enter a valid transaction amount");
  }

  return paise;
};

/**
 * Converts an integer paise value to a rupee number with at most 2 decimals.
 */
export const paiseToRupees = (paise) => {
  if (!Number.isSafeInteger(paise)) {
    throw new Error("Amount in paise must be a safe integer");
  }

  return paise / 100;
};

export const formatRupeesLabel = (paise) =>
  `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
