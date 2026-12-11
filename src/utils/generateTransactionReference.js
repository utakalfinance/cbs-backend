import crypto from "crypto";

export const generateTransactionReference = () => {
  const timestamp = Date.now().toString();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();

  return `KNB${timestamp}${random}`;
};