import SystemSetting from "../models/SystemSetting.js";
import { LedgerError } from "./ledger.service.js";
import { paiseToRupees, rupeesToPaise } from "../utils/money.js";

export const DEFAULT_SETTINGS = {
  institution: {
    bankName: "Utkal Finance Nidhi Ltd.",
    shortName: "Utkal Finance ",
    registrationNumber: "UTKL-CIN-U65999DL2026PLC0001",
    defaultIfscPrefix: "UTKL",
    defaultCurrency: "INR",
    supportEmail: "support@utkalfinance.com",
    supportPhone: "9876543210",
    financialYearStartMonth: 4,
  },
  limits: {
    dailyWithdrawalLimitPaise: 20000000,
    maxSingleWithdrawalPaise: 20000000,
    dailyTransferLimitPaise: 50000000,
    maxSingleTransferPaise: 50000000,
    minimumSavingsBalancePaise: 100000,
    makerCheckerMandatory: true,
  },
  rates: {
    savingsInterestRate: 4.0,
    defaultFdInterestRate: 7.5,
    defaultRdInterestRate: 7.0,
    fdPrematurePenaltyRate: 1.0,
    fdMinInterestDays: 7,
    maxLoanFoirPercent: 50,
    defaultLoanLatePenaltyRate: 2.0,
  },
  compliance: {
    sessionTimeoutMinutes: 60,
    passwordMinLength: 6,
    requireKycForLoans: true,
    requireKycForTermDeposits: false,
    maintenanceMode: false,
  },
};

const toPaiseOrUndefined = (rupeesVal, paiseVal, label) => {
  if (paiseVal !== undefined && paiseVal !== null && paiseVal !== "") {
    const num = Number(paiseVal);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new LedgerError(`${label} in paise must be a non-negative integer`, 400);
    }
    return num;
  }
  if (rupeesVal === undefined || rupeesVal === null || rupeesVal === "") {
    return undefined;
  }
  const num = Number(rupeesVal);
  if (Number.isFinite(num) && num === 0) {
    return 0;
  }
  try {
    return rupeesToPaise(rupeesVal);
  } catch {
    throw new LedgerError(`Invalid ${label} amount`, 400);
  }
};

export const formatSettingsResponse = (doc) => {
  const obj = doc.toObject ? doc.toObject() : doc;
  const limits = obj.limits || {};
  const institution = obj.institution || {};
  return {
    ...obj,
    institution: {
      ...institution,
      defaultCurrency: institution.defaultCurrency || "INR",
    },
    limits: {
      ...limits,
      dailyWithdrawalLimit: paiseToRupees(limits.dailyWithdrawalLimitPaise || 0),
      maxSingleWithdrawal: paiseToRupees(limits.maxSingleWithdrawalPaise || 0),
      dailyTransferLimit: paiseToRupees(limits.dailyTransferLimitPaise || 0),
      maxSingleTransfer: paiseToRupees(limits.maxSingleTransferPaise || 0),
      minimumSavingsBalance: paiseToRupees(limits.minimumSavingsBalancePaise || 0),
    },
  };
};

export const getOrCreateSettings = async () => {
  let settings = await SystemSetting.findOne({ configKey: "DEFAULT" }).populate(
    "updatedBy",
    "name email employeeId"
  );

  if (!settings) {
    settings = await SystemSetting.create({
      configKey: "DEFAULT",
      ...DEFAULT_SETTINGS,
    });
    settings = await SystemSetting.findById(settings._id).populate(
      "updatedBy",
      "name email employeeId"
    );
  }

  return formatSettingsResponse(settings);
};

export const updateSystemSettings = async (payload = {}, userId) => {
  let settings = await SystemSetting.findOne({ configKey: "DEFAULT" });
  if (!settings) {
    settings = await SystemSetting.create({
      configKey: "DEFAULT",
      ...DEFAULT_SETTINGS,
    });
  }

  if (payload.institution && typeof payload.institution === "object") {
    const inst = payload.institution;
    if (inst.bankName !== undefined) settings.institution.bankName = String(inst.bankName).trim();
    if (inst.shortName !== undefined) settings.institution.shortName = String(inst.shortName).trim();
    if (inst.registrationNumber !== undefined) {
      settings.institution.registrationNumber = String(inst.registrationNumber).trim();
    }
    if (inst.defaultIfscPrefix !== undefined) {
      settings.institution.defaultIfscPrefix = String(inst.defaultIfscPrefix)
        .trim()
        .toUpperCase();
    }
    if (inst.supportEmail !== undefined) {
      settings.institution.supportEmail = String(inst.supportEmail)
        .trim()
        .toLowerCase();
    }
    if (inst.supportPhone !== undefined) {
      settings.institution.supportPhone = String(inst.supportPhone).trim();
    }
    if (inst.financialYearStartMonth !== undefined) {
      settings.institution.financialYearStartMonth = Number(
        inst.financialYearStartMonth
      );
    }
  }

  if (payload.limits && typeof payload.limits === "object") {
    const lim = payload.limits;
    const dw = toPaiseOrUndefined(
      lim.dailyWithdrawalLimit,
      lim.dailyWithdrawalLimitPaise,
      "Daily withdrawal limit"
    );
    const sw = toPaiseOrUndefined(
      lim.maxSingleWithdrawal,
      lim.maxSingleWithdrawalPaise,
      "Max single withdrawal"
    );
    const dt = toPaiseOrUndefined(
      lim.dailyTransferLimit,
      lim.dailyTransferLimitPaise,
      "Daily transfer limit"
    );
    const st = toPaiseOrUndefined(
      lim.maxSingleTransfer,
      lim.maxSingleTransferPaise,
      "Max single transfer"
    );
    const msb = toPaiseOrUndefined(
      lim.minimumSavingsBalance,
      lim.minimumSavingsBalancePaise,
      "Minimum savings balance"
    );

    if (dw !== undefined) settings.limits.dailyWithdrawalLimitPaise = dw;
    if (sw !== undefined) settings.limits.maxSingleWithdrawalPaise = sw;
    if (dt !== undefined) settings.limits.dailyTransferLimitPaise = dt;
    if (st !== undefined) settings.limits.maxSingleTransferPaise = st;
    if (msb !== undefined) settings.limits.minimumSavingsBalancePaise = msb;
    if (lim.makerCheckerMandatory !== undefined) {
      settings.limits.makerCheckerMandatory = Boolean(lim.makerCheckerMandatory);
    }
  }

  if (
    settings.limits.maxSingleWithdrawalPaise >
    settings.limits.dailyWithdrawalLimitPaise
  ) {
    throw new LedgerError(
      "Max single withdrawal cannot exceed daily withdrawal limit",
      400
    );
  }
  if (
    settings.limits.maxSingleTransferPaise >
    settings.limits.dailyTransferLimitPaise
  ) {
    throw new LedgerError(
      "Max single transfer cannot exceed daily transfer limit",
      400
    );
  }

  if (payload.rates && typeof payload.rates === "object") {
    const r = payload.rates;
    const numFields = [
      "savingsInterestRate",
      "defaultFdInterestRate",
      "defaultRdInterestRate",
      "fdPrematurePenaltyRate",
      "fdMinInterestDays",
      "maxLoanFoirPercent",
      "defaultLoanLatePenaltyRate",
    ];
    for (const f of numFields) {
      if (r[f] !== undefined && r[f] !== "") {
        settings.rates[f] = Number(r[f]);
      }
    }
  }

  if (payload.compliance && typeof payload.compliance === "object") {
    const c = payload.compliance;
    if (c.sessionTimeoutMinutes !== undefined && c.sessionTimeoutMinutes !== "") {
      settings.compliance.sessionTimeoutMinutes = Number(c.sessionTimeoutMinutes);
    }
    if (c.passwordMinLength !== undefined && c.passwordMinLength !== "") {
      settings.compliance.passwordMinLength = Number(c.passwordMinLength);
    }
    if (c.requireKycForLoans !== undefined) {
      settings.compliance.requireKycForLoans = Boolean(c.requireKycForLoans);
    }
    if (c.requireKycForTermDeposits !== undefined) {
      settings.compliance.requireKycForTermDeposits = Boolean(
        c.requireKycForTermDeposits
      );
    }
    if (c.maintenanceMode !== undefined) {
      settings.compliance.maintenanceMode = Boolean(c.maintenanceMode);
    }
  }

  settings.updatedBy = userId;
  await settings.save();

  const populated = await SystemSetting.findById(settings._id).populate(
    "updatedBy",
    "name email employeeId"
  );
  return formatSettingsResponse(populated);
};

export const resetSystemSettings = async (userId) => {
  let settings = await SystemSetting.findOne({ configKey: "DEFAULT" });
  if (!settings) {
    settings = new SystemSetting({ configKey: "DEFAULT", ...DEFAULT_SETTINGS });
  } else {
    Object.assign(settings.institution, DEFAULT_SETTINGS.institution);
    Object.assign(settings.limits, DEFAULT_SETTINGS.limits);
    Object.assign(settings.rates, DEFAULT_SETTINGS.rates);
    Object.assign(settings.compliance, DEFAULT_SETTINGS.compliance);
  }
  settings.updatedBy = userId;
  await settings.save();

  const populated = await SystemSetting.findById(settings._id).populate(
    "updatedBy",
    "name email employeeId"
  );
  return formatSettingsResponse(populated);
};
