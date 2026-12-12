import { Router } from 'express';
import {
  repaymentLinkSchema,
  repaymentScheduleDeleteSchema,
  repaymentScheduleSchema,
  repaymentSettleSchema,
  repaymentTargetParamsSchema,
  type RepaymentTargetInput,
} from '../domain/schemas';
import { requirePremium } from '../middleware/requirePremium';
import { validate } from '../middleware/validate';
import {
  deleteRepaymentSchedule,
  linkRepayment,
  putRepaymentSchedule,
  settleRepayment,
} from '../services/repayment.service';
import { asyncHandler } from '../utils/asyncHandler';

const router = Router();
const target = '/:targetType/:targetId';
const validateTarget = validate(repaymentTargetParamsSchema, 'params');
router.use(requirePremium('planned_expenses'));

router.put(
  `${target}/schedule`,
  validateTarget,
  validate(repaymentScheduleSchema),
  asyncHandler(async (req, res) => {
    res.json(await putRepaymentSchedule(req.uid, req.params as RepaymentTargetInput, req.body));
  }),
);

router.delete(
  `${target}/schedule`,
  validateTarget,
  validate(repaymentScheduleDeleteSchema, 'query'),
  asyncHandler(async (req, res) => {
    res.json(
      await deleteRepaymentSchedule(
        req.uid,
        req.params as RepaymentTargetInput,
        req.query.scheduleId as string,
      ),
    );
  }),
);

router.post(
  `${target}/settle`,
  validateTarget,
  validate(repaymentSettleSchema),
  asyncHandler(async (req, res) => {
    res.json(await settleRepayment(req.uid, req.params as RepaymentTargetInput, req.body));
  }),
);

router.post(
  `${target}/link`,
  validateTarget,
  validate(repaymentLinkSchema),
  asyncHandler(async (req, res) => {
    res.json(await linkRepayment(req.uid, req.params as RepaymentTargetInput, req.body));
  }),
);

export const repaymentsRouter = router;
