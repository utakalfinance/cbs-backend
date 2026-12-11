import crypto from "crypto";

const buildCode = (prefix) => {
  const timestamp = Date.now().toString();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${prefix}${timestamp}${random}`;
};

export const generateDepositReference = () => buildCode("DEP");

export const generateDepositReceiptNumber = () => buildCode("RCPT");
