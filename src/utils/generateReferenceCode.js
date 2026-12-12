import crypto from "crypto";

export const generateReferenceCode = (prefix, byteLength = 4) => {
  const timestamp = Date.now().toString();
  const random = crypto.randomBytes(byteLength).toString("hex").toUpperCase();
  return `${prefix}${timestamp}${random}`;
};

export const generateDepositReference = () => generateReferenceCode("DEP");
export const generateDepositReceiptNumber = () => generateReferenceCode("RCPT");
export const generateTransferReference = () => generateReferenceCode("TRF");
export const generateTransferReceiptNumber = () => generateReferenceCode("TRCP");
export const generateWithdrawalReference = () => generateReferenceCode("WDR");
export const generateWithdrawalReceiptNumber = () => generateReferenceCode("WRCP");
