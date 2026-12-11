
import { ROLE_PERMISSIONS } from "../config/permissions.js";

const authorize = (...requiredPermissions) => {
  return (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const rolePermissions =
        ROLE_PERMISSIONS[req.user.role] || [];

      const hasPermission = requiredPermissions.every(
        (permission) => rolePermissions.includes(permission)
      );

      if (!hasPermission) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to perform this action",
        });
      }

      next();
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: "Authorization error",
      });
    }
  };
};

export default authorize;
