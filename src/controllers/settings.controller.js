import {
  getOrCreateSettings,
  resetSystemSettings,
  updateSystemSettings,
} from "../services/settings.service.js";

const handleSettingsError = (res, error, fallbackMessage) => {
  if (error.name === "ValidationError") {
    const firstMsg =
      Object.values(error.errors)[0]?.message || "Validation error";
    return res.status(400).json({ success: false, message: firstMsg });
  }
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || fallbackMessage,
  });
};

export const getSettings = async (req, res) => {
  try {
    const data = await getOrCreateSettings();
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleSettingsError(res, error, "Failed to load system settings");
  }
};

export const updateSettings = async (req, res) => {
  try {
    const data = await updateSystemSettings(req.body, req.user._id);
    return res.status(200).json({
      success: true,
      message: "System settings updated successfully",
      data,
    });
  } catch (error) {
    return handleSettingsError(res, error, "Failed to update system settings");
  }
};

export const resetSettings = async (req, res) => {
  try {
    const data = await resetSystemSettings(req.user._id);
    return res.status(200).json({
      success: true,
      message: "System settings restored to defaults",
      data,
    });
  } catch (error) {
    return handleSettingsError(res, error, "Failed to reset system settings");
  }
};
