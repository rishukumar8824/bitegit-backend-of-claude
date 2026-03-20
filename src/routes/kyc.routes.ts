import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getKycStatus,
  submitKyc,         submitKycValidation,
  getSubmissionDetail,
  kycUpload,
} from '../controllers/kyc.controller';

const router = Router();
router.use(authenticate);

router.get('/',                getKycStatus);           // GET  /api/v1/kyc
router.get('/submissions/:id', getSubmissionDetail);     // GET  /api/v1/kyc/submissions/:id

// Upload up to 4 documents: front_id, back_id, selfie, address_proof
router.post(
  '/submit',
  kycUpload.fields([
    { name: 'front_id',       maxCount: 1 },
    { name: 'back_id',        maxCount: 1 },
    { name: 'selfie',         maxCount: 1 },
    { name: 'address_proof',  maxCount: 1 },
  ]),
  submitKycValidation,
  submitKyc
);

export default router;
