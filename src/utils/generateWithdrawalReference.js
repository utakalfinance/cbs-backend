import crypto from "crypto";

const buildCode = (prefix) => {
  const timestamp = Date.now().toString();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${prefix}${timestamp}${random}`;
};

export const generateWithdrawalReference = () => buildCode("WDR");

export const generateWithdrawalReceiptNumber = () => buildCode("WRCP");
