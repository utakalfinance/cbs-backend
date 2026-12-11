import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  createEmployee,
  getEmployees,
  getEmployeeById,
  updateEmployee,
  updateEmployeeStatus,
} from "../controllers/employee.controller.js";

const router = express.Router();

router.use(protect);

router.get("/", authorize(PERMISSIONS.EMPLOYEE_VIEW), getEmployees);
router.post("/", authorize(PERMISSIONS.EMPLOYEE_CREATE), createEmployee);
router.get("/:id", authorize(PERMISSIONS.EMPLOYEE_VIEW), getEmployeeById);
router.put("/:id", authorize(PERMISSIONS.EMPLOYEE_UPDATE), updateEmployee);
router.patch(
  "/:id/status",
  authorize(PERMISSIONS.EMPLOYEE_DELETE),
  updateEmployeeStatus
);

export default router;
