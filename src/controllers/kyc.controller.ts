import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import prisma from '../config/database';
import { sendKycApprovedEmail } from '../services/email.service';
import { analyzeFaceMatch } from '../services/face-match.service';
import { safeLogAuditEvent } from '../services/audit.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── Multer Setup ─────────────────────────────────────────────────────────────

const UPLOAD_DIR = process.env.KYC_UPLOAD_DIR || path.join(process.cwd(), 'uploads', 'kyc');

// Ensure upload directory exists
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (req: any, file, cb) => {
    const userId  = req.user?.userId || 'unknown';
    const ts      = Date.now();
    const ext     = path.extname(file.originalname).toLowerCase();
    cb(null, `kyc_${userId}_${ts}_${file.fieldname}${ext}`);
  },
});

const fileFilter = (_req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const allowed = ['.jpg', '.jpeg', '.png', '.pdf', '.webp'];
  const ext     = path.extname(file.originalname).toLowerCase();
  if (allowed.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Only JPG, PNG, PDF, WEBP files are allowed'));
  }
};

export const kycUpload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 4 }, // 10MB per file, max 4 files
});

// ─── GET /kyc/status — current KYC level + submissions ───────────────────────

export async function getKycStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);

    const [user, submissions] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { kycLevel: true, email: true } }),
      prisma.kycSubmission.findMany({
        where: { userId },
        orderBy: { submittedAt: 'desc' },
        take: 5,
        select: {
          id: true,
          level: true,
          status: true,
          submittedAt: true,
          reviewedAt: true,
          rejectionReason: true,
          country: true,
          fullName: true,
          aiFaceMatchScore: true,
          aiFaceMatchStatus: true,
          aiFaceMatchSummary: true,
          aiReviewedAt: true,
        },
      }),
    ]);

    res.json({
      success: true,
      data: {
        currentLevel: user?.kycLevel ?? 0,
        levelLabel:   kycLevelLabel(user?.kycLevel ?? 0),
        submissions,
        limits:       kycLimitsForLevel(user?.kycLevel ?? 0),
      },
    });
  } catch (err) { next(err); }
}

function kycLevelLabel(level: number): string {
  return ['Unverified', 'Basic', 'Advanced', 'Institutional'][level] ?? 'Unknown';
}

function kycLimitsForLevel(level: number) {
  const limits = [
    { withdrawalDaily: 0,       depositDaily: 1000,   description: 'No withdrawals until KYC verified' },
    { withdrawalDaily: 10000,   depositDaily: 100000, description: 'Basic identity verified' },
    { withdrawalDaily: 1000000, depositDaily: 1000000, description: 'Full KYC verified' },
    { withdrawalDaily: -1,      depositDaily: -1,      description: 'Institutional limits' },
  ];
  return limits[level] ?? limits[0];
}

// ─── POST /kyc/submit — submit KYC documents ─────────────────────────────────

export const submitKycValidation = [
  body('level').isInt({ min: 1, max: 2 }).withMessage('level must be 1 or 2'),
  body('fullName').isString().trim().isLength({ min: 2, max: 100 }),
  body('dob').isISO8601().withMessage('dob must be ISO date (YYYY-MM-DD)'),
  body('country').isString().trim().isLength({ min: 2, max: 2 }).toUpperCase(),
  body('idNumber').optional().isString().trim().isLength({ max: 50 }),
];

export async function submitKyc(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId  = uid(req);
    const { level, fullName, dob, country, idNumber } = req.body;

    // Check if user already has a pending submission for this level
    const existing = await prisma.kycSubmission.findFirst({
      where: { userId, level: Number(level), status: 'pending' },
    });
    if (existing) {
      res.status(409).json({
        success: false,
        code:    'KYC_PENDING',
        message: 'You already have a pending KYC submission for this level',
      });
      return;
    }

    // Check current level
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { kycLevel: true } });
    if (user && user.kycLevel >= Number(level)) {
      res.status(400).json({
        success: false,
        code:    'KYC_ALREADY_VERIFIED',
        message: `You are already at KYC level ${user.kycLevel}`,
      });
      return;
    }

    // multer.fields() stores files as an object keyed by field name
    const uploaded = req.files as
      | Record<string, Express.Multer.File[]>
      | Express.Multer.File[]
      | undefined;
    const files = Array.isArray(uploaded)
      ? uploaded
      : uploaded
        ? Object.values(uploaded).flat()
        : [];
    const documents = files.map((f) => ({
      fieldname: f.fieldname,
      filename:  f.filename,
      mimetype:  f.mimetype,
      size:      f.size,
      path:      f.path,
      uploadedAt: new Date().toISOString(),
    }));

    if (documents.length === 0) {
      res.status(400).json({
        success: false,
        code:    'NO_DOCUMENTS',
        message: 'At least one document is required',
      });
      return;
    }

    const frontIdPath = documents.find((doc) => doc.fieldname === 'front_id')?.path ?? null;
    const selfiePath = documents.find((doc) => doc.fieldname === 'selfie')?.path ?? null;
    const faceMatch = await analyzeFaceMatch(frontIdPath, selfiePath);

    const submission = await prisma.kycSubmission.create({
      data: {
        userId,
        level:    Number(level),
        fullName,
        dob:      new Date(dob),
        country,
        idNumber: idNumber || null,
        documents,
        status:   'pending',
        aiFaceMatchScore: faceMatch.score,
        aiFaceMatchStatus: faceMatch.status,
        aiFaceMatchSummary: faceMatch.summary,
        aiReviewedAt: faceMatch.status === 'not_available' ? null : new Date(),
      },
    });

    await safeLogAuditEvent({
      req,
      category: 'kyc',
      action: 'kyc_submitted',
      targetUserId: userId,
      entityType: 'kyc_submission',
      entityId: submission.id,
      metadata: {
        level: Number(level),
        country,
        documentFields: documents.map((doc) => doc.fieldname),
        aiFaceMatchStatus: faceMatch.status,
        aiFaceMatchScore: faceMatch.score,
      },
    });

    res.status(201).json({
      success: true,
      message: 'KYC submission received. Review takes 1-3 business days.',
      data:    { submissionId: submission.id, level, status: 'pending' },
    });
  } catch (err) { next(err); }
}

// ─── GET /kyc/submissions/:id — single submission detail ─────────────────────

export async function getSubmissionDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;

    const submission = await prisma.kycSubmission.findFirst({
      where: { id, userId },
      select: {
        id: true,
        level: true,
        status: true,
        fullName: true,
        country: true,
        dob: true,
        submittedAt: true,
        reviewedAt: true,
        rejectionReason: true,
        rejectionNote: true,
        aiFaceMatchScore: true,
        aiFaceMatchStatus: true,
        aiFaceMatchSummary: true,
        aiReviewedAt: true,
        // Don't expose document paths (security)
      },
    });

    if (!submission) {
      res.status(404).json({ success: false, message: 'Submission not found' });
      return;
    }

    res.json({ success: true, data: submission });
  } catch (err) { next(err); }
}
