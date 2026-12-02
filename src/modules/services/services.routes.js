
import express from "express";

import { authMiddleware } from "../../middleware/auth.middleware.js";

import {
  uploadCacPersonnelDocuments,
  uploadStatutoryDocuments,
} from "../../middleware/document-upload.middleware.js";

import {
  submitCacRequestController,
  submitTinRequestController,
  submitScumlRequestController,
  listCustomerServiceRequests,
  getCustomerServiceRequestController,
  getCustomerServiceDocumentController,
} from "./services.controller.js";

const router = express.Router();

router.use(authMiddleware);

// =========================================================
// CAC — EXISTING ROUTE, UNCHANGED
// =========================================================

router.post(
  "/requests/cac",
  uploadCacPersonnelDocuments,
  submitCacRequestController
);

// =========================================================
// TIN
// =========================================================

router.post(
  "/requests/tin",
  uploadStatutoryDocuments,
  submitTinRequestController
);

// =========================================================
// SCUML
// =========================================================

router.post(
  "/requests/scuml",
  uploadStatutoryDocuments,
  submitScumlRequestController
);

// =========================================================
// CUSTOMER SERVICE HISTORY
// =========================================================

router.get(
  "/requests",
  listCustomerServiceRequests
);

router.get(
  "/requests/:requestId",
  getCustomerServiceRequestController
);

router.get(
  "/requests/:requestId/documents/:documentId/download",
  getCustomerServiceDocumentController
);

export default router;
