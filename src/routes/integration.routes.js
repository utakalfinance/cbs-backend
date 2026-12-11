import express from "express";
import { verifyIntegrationRequest } from "../middleware/integrationAuth.middleware.js";
import {
  getMemberOnboardingStatus,
  onboardPaidMember,
} from "../controllers/integration.controller.js";

const router = express.Router();

router.use(verifyIntegrationRequest);

router.post("/members/onboard", onboardPaidMember);
router.get("/members/:membershipId", getMemberOnboardingStatus);

export default router;
