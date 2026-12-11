const isCrossSiteHttps = () =>
  process.env.NODE_ENV === "production" ||
  String(process.env.CLIENT_URL || "").trim().startsWith("https://");

export const getAuthCookieOptions = () => {
  const crossSite = isCrossSiteHttps();
  return {
    httpOnly: true,
    secure: crossSite,
    sameSite: crossSite ? "none" : "lax",
    maxAge: 24 * 60 * 60 * 1000,
    path: "/",
  };
};

export const clearAuthCookie = (res) => {
  const { httpOnly, secure, sameSite, path } = getAuthCookieOptions();
  res.clearCookie("token", { httpOnly, secure, sameSite, path });
};
