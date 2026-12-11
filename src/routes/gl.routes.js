import express from "express";
import protect from "../middleware/auth.middleware.js";
import authorize from "../middleware/authorize.middleware.js";
import { PERMISSIONS } from "../config/permissions.js";

import {
  seedDefaultCOA,
  getGLAccounts,
  createGLAccount,
  updateGLAccountStatus,
  getGLAccountLedgerHandler,
  createJournalEntry,
  getJournalEntries,
  reverseJournalEntryHandler,
  getTrialBalanceHandler,
} from "../controllers/gl.controller.js";

const router = express.Router();

router.use(protect);

router.get(
  "/accounts",
  authorize(PERMISSIONS.GL_VIEW),
  getGLAccounts
);

router.post(
  "/accounts/seed",
  authorize(PERMISSIONS.GL_MANAGE),
  seedDefaultCOA
);

router.post(
  "/accounts",
  authorize(PERMISSIONS.GL_MANAGE),
  createGLAccount
);

router.patch(
  "/accounts/:id/status",
  authorize(PERMISSIONS.GL_MANAGE),
  updateGLAccountStatus
);

router.get(
  "/accounts/:id/ledger",
  authorize(PERMISSIONS.GL_VIEW),
  getGLAccountLedgerHandler
);

router.get(
  "/journals",
  authorize(PERMISSIONS.GL_VIEW),
  getJournalEntries
);

router.post(
  "/journals",
  authorize(PERMISSIONS.GL_POST),
  createJournalEntry
);

router.patch(
  "/journals/:id/reverse",
  authorize(PERMISSIONS.GL_POST),
  reverseJournalEntryHandler
);

router.get(
  "/trial-balance",
  authorize(PERMISSIONS.GL_VIEW),
  getTrialBalanceHandler
);

export default router;
