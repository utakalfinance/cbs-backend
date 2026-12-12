export const trimSlice = (value, maxLen) => {
  const str = String(value || "").trim();
  if (!str) return "";
  return maxLen ? str.slice(0, maxLen) : str;
};

export const normalizeIndianMobile = (raw) => {
  if (!raw) return "";
  let digits = String(raw).replace(/[\s()-]/g, "");
  if (digits.startsWith("+91") && digits.length === 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith("91") && digits.length === 12) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0") && digits.length === 11) {
    digits = digits.slice(1);
  }
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
};

const buildValidatedUtcDate = (year, month, day) => {
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() === year &&
    candidate.getUTCMonth() === month - 1 &&
    candidate.getUTCDate() === day
  ) {
    return candidate;
  }
  return null;
};

export const parseMemberDateOfBirth = (raw) => {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) || raw >= new Date() ? null : raw;
  }

  const str = String(raw).trim();
  if (!str) return null;

  let parsed = null;

  // DD/MM/YYYY or DD-MM-YYYY (common in Indian registration forms)
  const dmyMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmyMatch) {
    parsed = buildValidatedUtcDate(
      Number(dmyMatch[3]),
      Number(dmyMatch[2]),
      Number(dmyMatch[1])
    );
  } else {
    // YYYY-MM-DD
    const ymdMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (ymdMatch) {
      parsed = buildValidatedUtcDate(
        Number(ymdMatch[1]),
        Number(ymdMatch[2]),
        Number(ymdMatch[3])
      );
    } else {
      const candidate = new Date(str);
      if (!Number.isNaN(candidate.getTime())) {
        parsed = candidate;
      }
    }
  }

  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  if (parsed.getUTCFullYear() < 1900 || parsed >= new Date()) return null;
  return parsed;
};

export const normalizeGender = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "male" || clean === "m") return "male";
  if (clean === "female" || clean === "f") return "female";
  if (
    ["other", "others", "transgender", "non-binary", "nonbinary"].includes(clean)
  ) {
    return "other";
  }
  return undefined;
};

export const normalizeCommunicationPref = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "email") return "email";
  if (clean === "sms" || clean === "phone") return "sms";
  if (clean === "none") return "none";
  return "both";
};

export const normalizeGuardianRelationship = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "father") return "father";
  if (clean === "mother") return "mother";
  if (clean.includes("guardian")) return "legal_guardian";
  return clean ? "other" : "";
};

export const mapOvdType = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("aadha")) return "aadhaar";
  if (clean.includes("passport")) return "passport";
  if (clean.includes("voter") || clean.includes("epic")) return "voter_id";
  if (clean.includes("driving") || clean === "dl") return "driving_license";
  if (clean.includes("nrega")) return "nrega_job_card";
  if (clean.includes("npr")) return "npr_letter";
  if (clean.includes("pan")) return "pan";
  return "";
};

export const mapAddressProofType = (raw) => {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return "";
  if (
    clean.includes("utility") ||
    clean.includes("electric") ||
    clean.includes("water") ||
    clean.includes("gas") ||
    clean.includes("bill")
  ) {
    return "utility_bill";
  }
  if (clean.includes("bank") || clean.includes("statement") || clean.includes("passbook")) {
    return "bank_statement";
  }
  if (clean.includes("rent") || clean.includes("lease")) return "rent_agreement";
  if (clean.includes("property") || clean.includes("tax")) return "property_tax";
  return "other";
};

export const resolvePaidMembershipAmount = (member) => {
  if (typeof member?.paymentDetails?.amount === "number") {
    return member.paymentDetails.amount;
  }
  if (typeof member?.totalContribution === "number") {
    return member.totalContribution;
  }
  if (typeof member?.membershipAmount === "number") {
    return member.membershipAmount;
  }
  const nestedAmount = Number(member?.membershipDetails?.membershipAmount);
  return Number.isFinite(nestedAmount) ? nestedAmount : 0;
};

export const buildPermanentAddress = (addressDetails) => {
  if (!addressDetails) return undefined;
  const line1 = trimSlice(addressDetails.address1, 150);
  const line2 = trimSlice(
    [addressDetails.address2, addressDetails.villageTown]
      .filter(Boolean)
      .join(", "),
    150
  );
  const city = trimSlice(
    addressDetails.district || addressDetails.villageTown,
    80
  );
  const state = trimSlice(addressDetails.state, 80);
  const rawPin = trimSlice(addressDetails.pincode, 10);
  const pincode = /^\d{6}$/.test(rawPin) ? rawPin : undefined;

  if (!line1 && !line2 && !city && !state && !pincode) {
    return undefined;
  }

  return { line1, line2, city, state, pincode };
};

export const buildCurrentAddress = (addressDetails) => {
  if (!addressDetails || addressDetails.sameAsResidential !== false) {
    return { sameAsPermanent: true };
  }

  const rawPin = trimSlice(addressDetails.commPincode, 10);
  const pincode = /^\d{6}$/.test(rawPin) ? rawPin : undefined;

  return {
    sameAsPermanent: false,
    line1: trimSlice(addressDetails.commAddress1, 150),
    line2: trimSlice(
      [addressDetails.commAddress2, addressDetails.commVillageTown]
        .filter(Boolean)
        .join(", "),
      150
    ),
    city: trimSlice(
      addressDetails.commDistrict || addressDetails.commVillageTown,
      80
    ),
    state: trimSlice(addressDetails.commState, 80),
    pincode,
  };
};
