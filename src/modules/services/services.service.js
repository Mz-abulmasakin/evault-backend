
import { randomBytes } from "node:crypto";
import db from "../../config/database.js";

import {
  createServiceRequest,
  createServiceRequestDocument,
  findServiceRequestByUser,
  findServiceRequestsByUser,
  findCustomerServiceDocument,
  findCustomerServiceDocuments,
} from "./services.repository.js";

import { createNotification } from "../notification/notification.repository.js";

import {
  uploadPrivateDocument,
  createPrivateDocumentUrl,
  deletePrivateDocument,
} from "../../services/supabase.storage.service.js";

import {
  findWalletForUpdateByUserId,
  debitWallet,
} from "../wallet/wallet.repository.js";

import { createTransaction } from "../transactions/transaction.repository.js";

import {
  TRANSACTION_TYPES,
  TRANSACTION_STATUS,
} from "../transactions/transaction.constants.js";

import { verifyTransactionPin } from "../profile/profile.service.js";

// =========================================================
// ERROR HELPER
// =========================================================

function serviceError(message, status = 400, code = "SERVICE_REQUEST_ERROR") {
  const error = new Error(message);
  error.status = status;
  error.statusCode = status;
  error.code = code;
  return error;
}

// =========================================================
// CUSTOMER AUTHENTICATION VALIDATION
// =========================================================

function validateUserId(userId) {
  if (!userId) {
    throw serviceError("Authenticated user is required.", 401, "USER_ID_REQUIRED");
  }
}

// =========================================================
// PARSE REQUEST DETAILS
// =========================================================

function parseDetails(body = {}) {
  let details = body.details ?? body;

  if (typeof details === "string") {
    try {
      details = JSON.parse(details);
    } catch {
      throw serviceError("Invalid service request details.");
    }
  }

  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw serviceError("Valid service request details are required.");
  }

  let personnel = details.personnel;

  if (typeof personnel === "string") {
    try {
      personnel = JSON.parse(personnel);
    } catch {
      throw serviceError("Invalid personnel information.");
    }
  }

  if (personnel !== undefined && !Array.isArray(personnel)) {
    throw serviceError("Invalid personnel information.");
  }

  return {
    ...details,
    ...(personnel !== undefined ? { personnel } : {}),
  };
}

// =========================================================
// VALIDATE IMAGE CONTENT - CAC
// =========================================================

function validateImageFile(file, label) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw serviceError(`${label} is required.`);
  }

  if (file.buffer.length > 10 * 1024 * 1024) {
    throw serviceError(`${label} must not exceed 10 MB.`);
  }

  const buffer = file.buffer;

  const isJpeg =
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;

  const isPng =
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );

  if (!isJpeg && !isPng) {
    throw serviceError(`${label} must be a valid JPEG or PNG image.`);
  }

  const actualMime = isJpeg ? "image/jpeg" : "image/png";

  if (file.mimetype !== actualMime) {
    throw serviceError(`${label} file type does not match its actual contents.`);
  }

  return actualMime;
}

// =========================================================
// VALIDATE STATUTORY DOCUMENT CONTENT
// =========================================================

function validateStatutoryFile(file, label) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw serviceError(`${label} is required.`);
  }

  if (file.buffer.length > 10 * 1024 * 1024) {
    throw serviceError(`${label} must not exceed 10 MB.`);
  }

  const buffer = file.buffer;

  const isJpeg =
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;

  const isPng =
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );

  const isPdf =
    buffer.length >= 5 &&
    buffer.subarray(0, 5).toString("ascii") === "%PDF-";

  if (!isJpeg && !isPng && !isPdf) {
    throw serviceError(`${label} must be a valid JPEG, PNG or PDF document.`);
  }

  const actualMime = isJpeg
    ? "image/jpeg"
    : isPng
      ? "image/png"
      : "application/pdf";

  if (file.mimetype !== actualMime) {
    throw serviceError(`${label} file type does not match its actual contents.`);
  }

  return actualMime;
}

// =========================================================
// SANITIZE FILE NAME
// =========================================================

function safeFileName(name) {
  return String(name || "document")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 180);
}

// =========================================================
// VALIDATE CAC INFORMATION
// =========================================================

function validateCacDetails(details) {
  const entityType = String(details.entityType || "")
    .trim()
    .toLowerCase();

  const supportedTypes = ["business", "ltd", "ngo"];

  if (!supportedTypes.includes(entityType)) {
    throw serviceError("Invalid CAC entity type.");
  }

  const proposedNames = Array.isArray(details.proposedNames)
    ? details.proposedNames
    : [];

  const requiredNames = entityType === "ngo" ? 3 : 2;

  if (
    proposedNames.filter(
      (name) => typeof name === "string" && name.trim()
    ).length < requiredNames
  ) {
    throw serviceError(`Please provide at least ${requiredNames} proposed names.`);
  }

  if (!String(details.officeAddress || "").trim()) {
    throw serviceError("Office address is required.");
  }

  if (!String(details.businessNature || "").trim()) {
    throw serviceError("Business nature is required.");
  }

  if (entityType === "ltd") {
    const capital = Number(details.shareCapital);

    if (!Number.isFinite(capital) || capital < 1000000) {
      throw serviceError(
        "Limited liability company share capital must be at least ₦1,000,000."
      );
    }
  }

  const minimumPersonnel = entityType === "business" ? 1 : 2;

  if (details.personnel.length < minimumPersonnel) {
    throw serviceError(`At least ${minimumPersonnel} personnel record(s) are required.`);
  }

  if (details.personnel.length > 10) {
    throw serviceError("A maximum of 10 personnel records is allowed.");
  }

  details.personnel.forEach((person, index) => {
    if (!String(person.fullName || "").trim()) {
      throw serviceError(`Personnel ${index + 1}: full name is required.`);
    }

    if (!/^\d{11}$/.test(String(person.nin || "").trim())) {
      throw serviceError(`Personnel ${index + 1}: valid 11-digit NIN is required.`);
    }

    if (!String(person.role || "").trim()) {
      throw serviceError(`Personnel ${index + 1}: role is required.`);
    }
  });

  return entityType;
}

// =========================================================
// CAC REGISTRATION PRICING
// =========================================================

function getCacRegistrationFee(entityType) {
  const prices = {
    business: 29000,
    ltd: 40000,
    ngo: 95000,
  };

  const amount = prices[entityType];

  if (!amount) {
    throw serviceError("Unable to determine CAC registration fee.");
  }

  return amount;
}

// =========================================================
// GENERATE SERVICE REFERENCE
// =========================================================

function generateReference(prefix = "CAC") {
  const date = new Date()
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, "");

  const random = randomBytes(4).toString("hex").toUpperCase();

  return `EVS-${prefix}-${date}-${random}`;
}

// =========================================================
// SUBMIT CAC REQUEST WITH WALLET PAYMENT
// EXISTING CAC FLOW PRESERVED
// =========================================================

export async function submitCacServiceRequest({
  userId,
  body,
  files = {},
}) {
  if (!userId) {
    throw serviceError("Authenticated user is required.", 401, "USER_ID_REQUIRED");
  }

  const details = parseDetails(body);
  const entityType = validateCacDetails(details);
  const personnel = details.personnel;

  const amount = getCacRegistrationFee(entityType);
  const documentsToUpload = [];

  personnel.forEach((person, index) => {
    const passportField = `personnel_${index}_passport`;
    const signatureField = `personnel_${index}_signature`;

    const passport = files[passportField]?.[0];
    const signature = files[signatureField]?.[0];

    if (!passport) {
      throw serviceError(`Passport photograph is missing for personnel ${index + 1}.`);
    }

    if (!signature) {
      throw serviceError(`Signature is missing for personnel ${index + 1}.`);
    }

    documentsToUpload.push({
      file: passport,
      type: `PERSONNEL_${index + 1}_PASSPORT`,
      label: `Personnel ${index + 1} passport`,
      personIndex: index,
    });

    documentsToUpload.push({
      file: signature,
      type: `PERSONNEL_${index + 1}_SIGNATURE`,
      label: `Personnel ${index + 1} signature`,
      personIndex: index,
    });
  });

  for (const document of documentsToUpload) {
    document.mimeType = validateImageFile(document.file, document.label);
  }

  const reference = generateReference("CAC");
  const uploadedObjects = [];
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const wallet = await findWalletForUpdateByUserId(userId, client);

    if (!wallet) {
      throw serviceError("Wallet not found.", 404, "WALLET_NOT_FOUND");
    }

    if (wallet.status !== "ACTIVE") {
      throw serviceError("Your wallet is not active.", 403, "WALLET_INACTIVE");
    }

    const balanceBefore = Number(wallet.available_balance);

    if (!Number.isFinite(balanceBefore)) {
      throw serviceError("Unable to verify wallet balance.");
    }

    if (balanceBefore < amount) {
      throw serviceError(
        `Insufficient wallet balance. You need ₦${amount.toLocaleString("en-NG")} for this CAC registration.`,
        400,
        "INSUFFICIENT_BALANCE"
      );
    }

    const request = await createServiceRequest(
      {
        userId,
        reference,
        serviceType: "CAC",
        entityType,
        details: {
          proposedNames: details.proposedNames,
          officeAddress: details.officeAddress,
          businessNature: details.businessNature,
          shareCapital: details.shareCapital ?? null,
          personnel: personnel.map((person) => ({
            fullName: String(person.fullName).trim(),
            nin: String(person.nin).trim(),
            role: String(person.role).trim(),
          })),
        },
        amount,
        currency: "NGN",
        status: "SUBMITTED",
        paymentStatus: "PAID",
      },
      client
    );

    for (const document of documentsToUpload) {
      const uploaded = await uploadPrivateDocument({
        buffer: document.file.buffer,
        mimeType: document.mimeType,
        folder: `service-requests/${request.id}`,
      });

      uploadedObjects.push(uploaded.path);

      await createServiceRequestDocument(
        {
          requestId: request.id,
          uploadedByUserId: userId,
          documentType: document.type,
          fileName: safeFileName(document.file.originalname),
          mimeType: uploaded.mimeType,
          fileSize: uploaded.size,
          storageBucket: uploaded.bucket,
          storagePath: uploaded.path,
          visibility: "ADMIN",
          metadata: {
            personnelIndex: document.personIndex,
          },
        },
        client
      );
    }

    const updatedWallet = await debitWallet(wallet.id, amount, client);

    if (!updatedWallet) {
      throw serviceError(
        "Unable to debit wallet. Please check your balance.",
        400,
        "WALLET_DEBIT_FAILED"
      );
    }

    const balanceAfter = Number(updatedWallet.available_balance);

    const paymentTransaction = await createTransaction(
      {
        walletId: wallet.id,
        reference,
        type: TRANSACTION_TYPES.PAYMENT,
        amount,
        balanceBefore,
        balanceAfter,
        status: TRANSACTION_STATUS.SUCCESS,
        description: `CAC ${entityType.toUpperCase()} registration fee`,
        metadata: {
          service: "CAC",
          serviceRequestId: request.id,
          serviceReference: reference,
          entityType,
          currency: "NGN",
        },
      },
      client
    );

    await createNotification(
      {
        userId,
        title: "CAC Registration Submitted",
        message:
          `Your CAC ${entityType.toUpperCase()} registration request has been submitted successfully. ₦${amount.toLocaleString("en-NG")} was debited from your wallet.`,
        type: "INFO",
        metadata: {
          serviceType: "CAC",
          requestId: request.id,
          reference,
          amount,
          paymentStatus: "PAID",
          transactionId: paymentTransaction.id,
          status: "SUBMITTED",
        },
      },
      client
    );

    await client.query("COMMIT");

    return {
      request: {
        id: request.id,
        reference: request.reference,
        serviceType: request.service_type,
        entityType: request.entity_type,
        status: request.status,
        paymentStatus: "PAID",
        amount,
        submittedAt: request.submitted_at,
      },
      transaction: {
        id: paymentTransaction.id,
        reference: paymentTransaction.reference,
        type: paymentTransaction.type,
        amount: Number(paymentTransaction.amount),
        status: paymentTransaction.status,
        balanceBefore,
        balanceAfter,
      },
      message: "CAC registration submitted and payment successful.",
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    for (const objectPath of uploadedObjects) {
      try {
        await deletePrivateDocument(objectPath);
      } catch (cleanupError) {
        console.error("CAC DOCUMENT CLEANUP ERROR:", cleanupError.message);
      }
    }

    throw error;
  } finally {
    client.release();
  }
}

// =========================================================
// STATUTORY SERVICE PRICING
// =========================================================

function getStatutoryFee(serviceType, entityType) {
  if (serviceType === "TIN") {
    if (entityType === "INDIVIDUAL") return 2000;
    if (entityType === "CORPORATE") return 6500;
  }

  if (serviceType === "SCUML") {
    return 30000;
  }

  throw serviceError("Unable to determine service fee.");
}

// =========================================================
// NORMALIZE DOCUMENT TYPES
// =========================================================

function normalizeDocumentType(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
}

// =========================================================
// VALIDATE TIN DETAILS AND REQUIRED DOCUMENTS
// =========================================================

function prepareTinSubmission(details, files) {
  const entityType = String(
    details.entityType || details.taxpayerType || ""
  ).trim().toUpperCase();

  if (!["INDIVIDUAL", "CORPORATE"].includes(entityType)) {
    throw serviceError("Select Individual or Corporate TIN registration.");
  }

  const email = String(details.email || "").trim().toLowerCase();
  const phone = String(details.phone || "").trim();
  const address = String(details.address || "").trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw serviceError("A valid email address is required.");
  }

  if (!phone) {
    throw serviceError("Phone number is required.");
  }

  if (!address) {
    throw serviceError("Address is required.");
  }

  let sanitizedDetails;

  if (entityType === "INDIVIDUAL") {
    const fullName = String(details.fullName || "").trim();
    const nin = String(details.nin || "").trim();

    if (!fullName) {
      throw serviceError("Full name is required.");
    }

    if (!/^\d{11}$/.test(nin)) {
      throw serviceError("A valid 11-digit NIN is required.");
    }

    sanitizedDetails = {
      taxpayerType: "INDIVIDUAL",
      fullName,
      nin,
      email,
      phone,
      address,
    };
  } else {
    const companyName = String(details.companyName || "").trim();
    const cacNumber = String(details.cacNumber || details.cacNumber || "").trim();

    if (!companyName) {
      throw serviceError("Company name is required.");
    }

    if (!cacNumber) {
      throw serviceError("CAC registration number is required.");
    }

    sanitizedDetails = {
      taxpayerType: "CORPORATE",
      companyName,
      cacNumber,
      email,
      phone,
      address,
    };
  }

  const suppliedTypes = Array.isArray(details.documentTypes)
    ? details.documentTypes.map(normalizeDocumentType)
    : [];

  if (!Array.isArray(files) || files.length === 0) {
    throw serviceError("Please attach the required TIN documents.");
  }

  if (suppliedTypes.length !== files.length) {
    throw serviceError(
      "Document types must be supplied for every uploaded TIN document."
    );
  }

  const requiredTypes = entityType === "INDIVIDUAL"
    ? ["GOVERNMENT_ID", "RESIDENTIAL_UTILITY_BILL"]
    : ["CAC_CERTIFICATE", "MEMART_STATUS_REPORT", "OFFICE_UTILITY_BILL"];

  const documents = files.map((file, index) => ({
    file,
    type: suppliedTypes[index],
    label: suppliedTypes[index].replace(/_/g, " "),
  }));

  for (const requiredType of requiredTypes) {
    if (!documents.some((document) => document.type === requiredType)) {
      throw serviceError(
        `Required TIN document missing: ${requiredType.replace(/_/g, " ")}.`
      );
    }
  }

  if (documents.length !== requiredTypes.length) {
    throw serviceError("Please upload only the required TIN documents.");
  }

  for (const document of documents) {
    document.mimeType = validateStatutoryFile(
      document.file,
      document.label
    );
  }

  return {
    entityType,
    details: sanitizedDetails,
    documents,
  };
}

// =========================================================
// VALIDATE SCUML DETAILS AND DOCUMENT
// =========================================================

function prepareScumlSubmission(details, files) {
  const companyName = String(details.companyName || "").trim();
  const cacNumber = String(details.cacNumber || "").trim();
  const businessAddress = String(details.businessAddress || "").trim();
  const businessActivity = String(details.businessActivity || "").trim();

  const bankDetails = details.bankDetails || {};
  const director = details.director || {};

  const bankName = String(bankDetails.bankName || "").trim();
  const accountName = String(bankDetails.accountName || "").trim();
  const accountNumber = String(bankDetails.accountNumber || "").trim();

  const directorName = String(director.fullName || "").trim();
  const directorBVN = String(director.bvn || "").trim();
  const idType = String(director.idType || "").trim();

  if (!companyName) throw serviceError("Company name is required.");
  if (!cacNumber) throw serviceError("CAC registration number is required.");
  if (!businessAddress) throw serviceError("Business address is required.");
  if (!businessActivity) throw serviceError("Business activity is required.");

  if (!bankName || !accountName || !/^\d{10}$/.test(accountNumber)) {
    throw serviceError("Valid company bank details are required.");
  }

  if (!directorName) throw serviceError("Director name is required.");

  if (!/^\d{11}$/.test(directorBVN)) {
    throw serviceError("Director BVN must contain exactly 11 digits.");
  }

  if (!idType) throw serviceError("Director identification type is required.");

  if (!Array.isArray(files) || files.length !== 1) {
    throw serviceError("Upload one director identification document.");
  }

  const document = {
    file: files[0],
    type: "DIRECTOR_ID",
    label: "Director identification document",
  };

  document.mimeType = validateStatutoryFile(
    document.file,
    document.label
  );

  return {
    entityType: "CORPORATE",
    details: {
      requestCategory: "PRELIMINARY_COMPANY_INFORMATION",
      companyName,
      cacNumber,
      businessAddress,
      businessActivity,
      bankDetails: {
        bankName,
        accountName,
        accountNumber,
      },
      director: {
        fullName: directorName,
        bvn: directorBVN,
        idType,
      },
    },
    documents: [document],
  };
}

// =========================================================
// SUBMIT TIN OR SCUML REQUEST WITH WALLET PAYMENT
// =========================================================

async function submitStatutoryServiceRequest({
  userId,
  body = {},
  files = [],
  serviceType,
}) {
  validateUserId(userId);

  const details = parseDetails(body);
  const transactionPin = String(
    body.transactionPin || body.pin || ""
  );

  if (!/^\d{4}$/.test(transactionPin)) {
    throw serviceError("Enter your four-digit transaction PIN.");
  }

  try {
    await verifyTransactionPin(userId, transactionPin);
  } catch (error) {
    throw serviceError(
      error.message || "Transaction PIN verification failed.",
      400,
      "INVALID_TRANSACTION_PIN"
    );
  }

  const prepared = serviceType === "TIN"
    ? prepareTinSubmission(details, files)
    : prepareScumlSubmission(details, files);

  const entityType = prepared.entityType;
  const amount = getStatutoryFee(serviceType, entityType);
  const reference = generateReference(serviceType);
  const uploadedObjects = [];
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const wallet = await findWalletForUpdateByUserId(userId, client);

    if (!wallet) {
      throw serviceError("Wallet not found.", 404, "WALLET_NOT_FOUND");
    }

    if (wallet.status !== "ACTIVE") {
      throw serviceError("Your wallet is not active.", 403, "WALLET_INACTIVE");
    }

    const balanceBefore = Number(wallet.available_balance);

    if (!Number.isFinite(balanceBefore)) {
      throw serviceError("Unable to verify wallet balance.");
    }

    if (balanceBefore < amount) {
      throw serviceError(
        `Insufficient wallet balance. You need ₦${amount.toLocaleString("en-NG")} for this ${serviceType} service.`,
        400,
        "INSUFFICIENT_BALANCE"
      );
    }

    const request = await createServiceRequest(
      {
        userId,
        reference,
        serviceType,
        entityType,
        details: prepared.details,
        amount,
        currency: "NGN",
        status: "SUBMITTED",
        paymentStatus: "PAID",
      },
      client
    );

    for (const document of prepared.documents) {
      const uploaded = await uploadPrivateDocument({
        buffer: document.file.buffer,
        mimeType: document.mimeType,
        folder: `service-requests/${request.id}`,
      });

      uploadedObjects.push(uploaded.path);

      await createServiceRequestDocument(
        {
          requestId: request.id,
          uploadedByUserId: userId,
          documentType: document.type,
          fileName: safeFileName(document.file.originalname),
          mimeType: uploaded.mimeType,
          fileSize: uploaded.size,
          storageBucket: uploaded.bucket,
          storagePath: uploaded.path,
          visibility: "ADMIN",
          metadata: {
            serviceType,
          },
        },
        client
      );
    }

    const updatedWallet = await debitWallet(wallet.id, amount, client);

    if (!updatedWallet) {
      throw serviceError(
        "Unable to debit wallet. Please check your balance.",
        400,
        "WALLET_DEBIT_FAILED"
      );
    }

    const balanceAfter = Number(updatedWallet.available_balance);

    const paymentTransaction = await createTransaction(
      {
        walletId: wallet.id,
        reference,
        type: TRANSACTION_TYPES.PAYMENT,
        amount,
        balanceBefore,
        balanceAfter,
        status: TRANSACTION_STATUS.SUCCESS,
        description: `${serviceType} ${entityType} service fee`,
        metadata: {
          service: serviceType,
          serviceRequestId: request.id,
          serviceReference: reference,
          entityType,
          currency: "NGN",
        },
      },
      client
    );

    await createNotification(
      {
        userId,
        title: `${serviceType} Request Submitted`,
        message:
          `Your ${serviceType} request has been submitted successfully. ₦${amount.toLocaleString("en-NG")} was debited from your wallet.`,
        type: "INFO",
        metadata: {
          serviceType,
          requestId: request.id,
          reference,
          amount,
          paymentStatus: "PAID",
          transactionId: paymentTransaction.id,
          status: "SUBMITTED",
        },
      },
      client
    );

    await client.query("COMMIT");

    return {
      request: {
        id: request.id,
        reference: request.reference,
        serviceType: request.service_type,
        entityType: request.entity_type,
        status: request.status,
        paymentStatus: "PAID",
        amount,
        submittedAt: request.submitted_at,
      },
      transaction: {
        id: paymentTransaction.id,
        reference: paymentTransaction.reference,
        type: paymentTransaction.type,
        amount: Number(paymentTransaction.amount),
        status: paymentTransaction.status,
        balanceBefore,
        balanceAfter,
      },
      message: `${serviceType} request submitted and payment successful.`,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    for (const objectPath of uploadedObjects) {
      try {
        await deletePrivateDocument(objectPath);
      } catch (cleanupError) {
        console.error(
          `${serviceType} DOCUMENT CLEANUP ERROR:`,
          cleanupError.message
        );
      }
    }

    throw error;
  } finally {
    client.release();
  }
}

// =========================================================
// CUSTOMER: SUBMIT TIN REQUEST
// =========================================================

export async function submitTinServiceRequest({
  userId,
  body,
  files = [],
}) {
  return submitStatutoryServiceRequest({
    userId,
    body,
    files,
    serviceType: "TIN",
  });
}

// =========================================================
// CUSTOMER: SUBMIT SCUML REQUEST
// =========================================================

export async function submitScumlServiceRequest({
  userId,
  body,
  files = [],
}) {
  return submitStatutoryServiceRequest({
    userId,
    body,
    files,
    serviceType: "SCUML",
  });
}

// =========================================================
// CUSTOMER: LIST SERVICE REQUESTS
// =========================================================

export async function getCustomerServiceRequests({
  userId,
  limit = 50,
  offset = 0,
}) {
  validateUserId(userId);

  const safeLimit = Math.min(
    Math.max(Number.parseInt(limit, 10) || 50, 1),
    100
  );

  const safeOffset = Math.max(
    Number.parseInt(offset, 10) || 0,
    0
  );

  const requests = await findServiceRequestsByUser(
    userId,
    safeLimit,
    safeOffset
  );

  return {
    requests,
    pagination: {
      limit: safeLimit,
      offset: safeOffset,
      returned: requests.length,
      hasMore: requests.length === safeLimit,
    },
  };
}

// =========================================================
// CUSTOMER: VIEW ONE SERVICE REQUEST
// =========================================================

export async function getCustomerServiceRequestDetails({
  userId,
  requestId,
}) {
  validateUserId(userId);

  if (!requestId) {
    throw serviceError("Service request ID is required.");
  }

  const request = await findServiceRequestByUser(requestId, userId);

  if (!request) {
    throw serviceError(
      "Service request not found.",
      404,
      "SERVICE_REQUEST_NOT_FOUND"
    );
  }

  const documents = await findCustomerServiceDocuments(
    request.id,
    userId
  );

  const documentsWithLinks = await Promise.all(
    documents.map(async (document) => {
      const signedUrl = await createPrivateDocumentUrl(
        document.storage_path
      );

      return {
        id: document.id,
        requestId: document.request_id,
        documentType: document.document_type,
        fileName: document.file_name,
        mimeType: document.mime_type,
        fileSize: Number(document.file_size),
        createdAt: document.created_at,
        downloadUrl: signedUrl.url,
        downloadUrlExpiresIn: signedUrl.expiresIn,
      };
    })
  );

  return {
    request,
    documents: documentsWithLinks,
  };
}

// =========================================================
// CUSTOMER: GET ONE DOCUMENT DOWNLOAD LINK
// =========================================================

export async function getCustomerServiceDocumentDownload({
  userId,
  requestId,
  documentId,
}) {
  validateUserId(userId);

  if (!requestId || !documentId) {
    throw serviceError(
      "Service request ID and document ID are required."
    );
  }

  const document = await findCustomerServiceDocument(
    requestId,
    documentId,
    userId
  );

  if (!document) {
    throw serviceError(
      "Document not found or access denied.",
      404,
      "SERVICE_DOCUMENT_NOT_FOUND"
    );
  }

  const signedUrl = await createPrivateDocumentUrl(
    document.storage_path
  );

  return {
    document: {
      id: document.id,
      requestId: document.request_id,
      documentType: document.document_type,
      fileName: document.file_name,
      mimeType: document.mime_type,
      fileSize: Number(document.file_size),
      createdAt: document.created_at,
    },
    downloadUrl: signedUrl.url,
    downloadUrlExpiresIn: signedUrl.expiresIn,
  };
}
