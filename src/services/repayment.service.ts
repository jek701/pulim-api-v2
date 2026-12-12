import {
  documentKey,
  filterQuery,
  patchValue,
  queryTable,
  runSqlTransaction,
  type DocumentData,
  type SqlTransaction,
} from '../db/documents';
import { balanceDelta } from '../domain/balance';
import { clientNow } from '../domain/clientTime';
import { calcDebtTotal } from '../domain/debt';
import {
  isRepaymentDay,
  type RepaymentReference,
  type RepaymentSchedule,
} from '../domain/repayments';
import type {
  RepaymentLinkInput,
  RepaymentScheduleInput,
  RepaymentSettleInput,
  RepaymentTargetInput,
} from '../domain/schemas';
import {
  cardsCol,
  readOwned,
  resolveCreateTarget,
  txnsCol,
  writeCreated,
  type OwnedDoc,
} from '../repositories/sql.helpers';
import { AppError } from '../utils/AppError';

const targetKey = ({ targetType, targetId }: RepaymentTargetInput) =>
  documentKey(targetType === 'debt' ? 'debts' : 'cards', targetId);

const snapshot = (target: OwnedDoc, patch: DocumentData = {}): DocumentData & { id: string } => ({
  ...target.data,
  ...patch,
  id: target.ref.id,
});

const isPersonal = (data: DocumentData) => data.scope !== 'household' && !data.householdId;
const round2 = (amount: number) => Math.round(amount * 100) / 100;

const scheduleChanged = () =>
  AppError.conflict('REPAYMENT_SCHEDULE_CHANGED', 'The repayment schedule has changed.');
const transactionMismatch = () =>
  new AppError(400, 'REPAYMENT_TRANSACTION_MISMATCH', 'This operation does not repay the target.');
const accountMismatch = () =>
  new AppError(400, 'REPAYMENT_ACCOUNT_MISMATCH', 'This account cannot fund the repayment.');
const amountExceedsRemaining = () =>
  AppError.conflict(
    'REPAYMENT_AMOUNT_EXCEEDS_REMAINING',
    'The payment exceeds the remaining balance.',
  );

function checkTarget(target: OwnedDoc, { targetType }: RepaymentTargetInput): void {
  const eligible =
    targetType === 'debt' ? target.data.direction === 'i_owe' : target.data.cardType === 'credit';
  if (!eligible || !isPersonal(target.data)) {
    throw AppError.badRequest('This target cannot have a repayment schedule.');
  }
}

function remaining(target: OwnedDoc, { targetType }: RepaymentTargetInput): number {
  const amount =
    targetType === 'debt'
      ? target.data.isPaid
        ? 0
        : calcDebtTotal(target.data.amount, target.data.commission) - (target.data.paidAmount ?? 0)
      : target.data.balance;
  return Math.max(0, round2(amount));
}

function assertWithinRemaining(amount: number, outstanding: number): void {
  if (!(outstanding > 0 && amount <= outstanding)) throw amountExceedsRemaining();
}

function sameReference(value: unknown, ref: RepaymentReference): boolean {
  if (!value || typeof value !== 'object') return false;
  const marker = value as RepaymentReference;
  return (
    marker.targetType === ref.targetType &&
    marker.targetId === ref.targetId &&
    marker.scheduleId === ref.scheduleId &&
    marker.day === ref.day
  );
}

function readOccurrence(target: OwnedDoc, ref: RepaymentReference): RepaymentSchedule {
  const schedule: RepaymentSchedule | undefined = target.data.repaymentSchedule;
  if (!schedule || schedule.id !== ref.scheduleId || schedule.currency !== target.data.currency) {
    throw scheduleChanged();
  }
  if (!isRepaymentDay(schedule, ref.day)) {
    throw AppError.badRequest('This day is not part of the repayment schedule.');
  }
  if (Object.hasOwn(schedule.settled, ref.day)) {
    throw AppError.conflict('REPAYMENT_ALREADY_SETTLED', 'This repayment is already recorded.');
  }
  return schedule;
}

const withSettlement = (
  schedule: RepaymentSchedule,
  day: string,
  transactionId: string,
  completed: boolean,
): RepaymentSchedule => ({
  ...schedule,
  settled: { ...schedule.settled, [day]: transactionId },
  ...(completed ? { completed: true } : {}),
});

const repaymentRef = (
  target: RepaymentTargetInput,
  input: Pick<RepaymentSettleInput, 'scheduleId' | 'day'>,
): RepaymentReference => ({ ...target, scheduleId: input.scheduleId, day: input.day });

export async function putRepaymentSchedule(
  uid: string,
  targetInput: RepaymentTargetInput,
  input: RepaymentScheduleInput,
) {
  const { expectedScheduleId, ...rule } = input;
  return runSqlTransaction(async (tx) => {
    const target = await readOwned(tx, targetKey(targetInput), uid);
    checkTarget(target, targetInput);
    const current: RepaymentSchedule | undefined = target.data.repaymentSchedule;
    if (current?.id === rule.id) {
      if (
        current.startDay === rule.startDay &&
        current.cadence === rule.cadence &&
        current.amount === rule.amount &&
        current.currency === rule.currency
      ) {
        return { target: snapshot(target) };
      }
      throw scheduleChanged();
    }
    if ((current?.id ?? null) !== expectedScheduleId || target.data.currency !== rule.currency) {
      throw scheduleChanged();
    }
    const outstanding = remaining(target, targetInput);
    assertWithinRemaining(rule.amount ?? outstanding, outstanding);
    const repaymentSchedule: RepaymentSchedule = {
      ...rule,
      currency: target.data.currency,
      settled: {},
    };
    tx.patch(target.ref, { repaymentSchedule });
    return { target: snapshot(target, { repaymentSchedule }) };
  });
}

export async function deleteRepaymentSchedule(
  uid: string,
  targetInput: RepaymentTargetInput,
  scheduleId: string,
) {
  return runSqlTransaction(async (tx) => {
    const target = await readOwned(tx, targetKey(targetInput), uid);
    const current: RepaymentSchedule | undefined = target.data.repaymentSchedule;
    if (!current) return { target: snapshot(target) };
    if (current.id !== scheduleId) throw scheduleChanged();
    tx.patch(target.ref, { repaymentSchedule: patchValue.delete() });
    const result = snapshot(target);
    delete result.repaymentSchedule;
    return { target: result };
  });
}

/** Commit the transfer/repayment, both ledger sides, and the occurrence in one transaction. */
export async function settleRepayment(
  uid: string,
  targetInput: RepaymentTargetInput,
  input: RepaymentSettleInput,
) {
  const reference = repaymentRef(targetInput, input);
  const isDebt = targetInput.targetType === 'debt';
  const date = clientNow(input.date);
  return runSqlTransaction(async (tx) => {
    const operation = await resolveCreateTarget(tx, txnsCol(), uid, input.transactionId);
    const target = await readOwned(tx, targetKey(targetInput), uid);
    if (operation.existing) {
      const existing = operation.existing;
      if (
        !sameReference(existing.repayment, reference) ||
        existing.cardId !== input.accountId ||
        (isDebt
          ? existing.amount !== input.amount
          : existing.toAmount !== input.amount ||
            existing.amount !== (input.sourceAmount ?? input.amount))
      ) {
        throw AppError.conflict('ID_CONFLICT', 'This id cannot be used.');
      }
      return { target: snapshot(target), transaction: existing };
    }
    checkTarget(target, targetInput);
    const schedule = readOccurrence(target, reference);
    if (schedule.completed) throw scheduleChanged();
    const outstanding = remaining(target, targetInput);
    assertWithinRemaining(input.amount, outstanding);
    const source = await readOwned(tx, documentKey(cardsCol(), input.accountId), uid);
    if (
      !isPersonal(source.data) ||
      (source.data.cardType !== 'debit' && source.data.cardType !== 'cash')
    ) {
      throw accountMismatch();
    }
    const sameCurrency = source.data.currency === target.data.currency;
    if (
      sameCurrency
        ? input.sourceAmount !== undefined && input.sourceAmount !== input.amount
        : isDebt || input.sourceAmount === undefined
    ) {
      throw accountMismatch();
    }
    const sourceAmount = input.sourceAmount ?? input.amount;
    if (!(source.data.balance >= sourceAmount)) {
      throw AppError.conflict(
        'REPAYMENT_INSUFFICIENT_FUNDS',
        'The source account has insufficient funds.',
      );
    }
    const repaymentSchedule = withSettlement(
      schedule,
      input.day,
      operation.ref.id,
      input.amount === outstanding,
    );
    const paidAmount = isDebt ? round2((target.data.paidAmount ?? 0) + input.amount) : 0;
    const targetPatch = isDebt
      ? {
          paidAmount,
          isPaid:
            round2(calcDebtTotal(target.data.amount, target.data.commission) - paidAmount) <= 0,
          repaymentSchedule,
        }
      : {
          balance: Math.max(
            0,
            round2(target.data.balance + balanceDelta('credit', 'income', input.amount)),
          ),
          repaymentSchedule,
        };
    const transaction = {
      type: 'expense',
      categoryId: '',
      cardId: input.accountId,
      date,
      userId: uid,
      createdAt: date,
      repayment: reference,
      ...(isDebt
        ? {
            amount: input.amount,
            currency: target.data.currency,
            debtId: target.ref.id,
            source: 'debt_payment',
            sourceLabel: `Debt: ${target.data.person}`,
          }
        : {
            amount: sourceAmount,
            currency: source.data.currency,
            toCardId: target.ref.id,
            toAmount: input.amount,
            toCurrency: target.data.currency,
            source: 'transfer',
            sourceLabel: `Transfer: ${source.data.name} -> ${target.data.name}`,
          }),
    };
    writeCreated(tx, operation, transaction);
    tx.patch(source.ref, {
      balance: round2(
        source.data.balance + balanceDelta(source.data.cardType, 'expense', sourceAmount),
      ),
    });
    tx.patch(target.ref, targetPatch);
    return {
      target: snapshot(target, targetPatch),
      transaction: { id: operation.ref.id, ...transaction },
    };
  });
}

/** Settle an occurrence with an existing payment, leaving the ledger untouched. */
export async function linkRepayment(
  uid: string,
  targetInput: RepaymentTargetInput,
  input: RepaymentLinkInput,
) {
  const reference = repaymentRef(targetInput, input);
  return runSqlTransaction(async (tx) => {
    const transaction = await readOwned(
      tx,
      documentKey(txnsCol(), input.transactionId),
      uid,
      'Transaction not found.',
    );
    const target = await readOwned(tx, targetKey(targetInput), uid);
    const data = transaction.data;
    if (sameReference(data.repayment, reference)) {
      return { target: snapshot(target), transaction: snapshot(transaction) };
    }
    if (data.repayment) {
      throw AppError.conflict(
        'REPAYMENT_ALREADY_LINKED',
        'This operation is already linked to a repayment.',
      );
    }
    checkTarget(target, targetInput);
    const schedule = readOccurrence(target, reference);
    const inboundAmount = data.toAmount ?? (data.currency === schedule.currency ? data.amount : 0);
    const matches =
      targetInput.targetType === 'debt'
        ? data.source === 'debt_payment' &&
          data.debtId === target.ref.id &&
          data.currency === schedule.currency
        : data.source === 'transfer' &&
          data.toCardId === target.ref.id &&
          typeof data.cardId === 'string' &&
          data.cardId !== target.ref.id &&
          (data.toCurrency ?? data.currency) === schedule.currency &&
          Number.isFinite(inboundAmount) &&
          inboundAmount > 0;
    if (
      !matches ||
      !isPersonal(data) ||
      data.type !== 'expense' ||
      !Number.isFinite(data.amount) ||
      data.amount <= 0
    ) {
      throw transactionMismatch();
    }
    // Ordinary plan links also lock the operation first, so their plain read sees the committed winner.
    const plans = await tx.readSnapshot(
      filterQuery(queryTable('planned_expenses'), 'userId', '==', uid),
    );
    if (
      plans.rows.some((plan) => Object.values(plan.data.paid ?? {}).includes(input.transactionId))
    ) {
      throw AppError.conflict(
        'REPAYMENT_ALREADY_LINKED',
        'This operation is already linked to a plan.',
      );
    }
    const repaymentSchedule = withSettlement(
      schedule,
      input.day,
      transaction.ref.id,
      remaining(target, targetInput) === 0,
    );
    tx.patch(transaction.ref, { repayment: reference });
    tx.patch(target.ref, { repaymentSchedule });
    return {
      target: snapshot(target, { repaymentSchedule }),
      transaction: snapshot(transaction, { repayment: reference }),
    };
  });
}

/** Read rollback data while the deleted transaction and its repayment target are locked. */
export async function readRepaymentDeleteChange(
  tx: SqlTransaction,
  uid: string,
  transactionId: string,
  data: DocumentData,
) {
  const reference: RepaymentReference | undefined = data.repayment;
  if (!reference) return null;
  const isDebt = reference.targetType === 'debt';
  if (
    isDebt
      ? data.source !== 'debt_payment' || data.debtId !== reference.targetId
      : reference.targetType !== 'credit' ||
        data.source !== 'transfer' ||
        data.toCardId !== reference.targetId
  ) {
    return null;
  }
  const ref = targetKey(reference);
  const target = await tx.read(ref);
  if (!target.exists || target.data.userId !== uid) return null;
  const patch: DocumentData = {};
  let reopensBalance = false;
  if (isDebt && target.data.direction === 'i_owe' && data.type === 'expense') {
    const paidAmount = Math.max(0, round2((target.data.paidAmount ?? 0) - data.amount));
    const isPaid =
      round2(calcDebtTotal(target.data.amount, target.data.commission) - paidAmount) <= 0;
    patch.paidAmount = paidAmount;
    patch.isPaid = isPaid;
    reopensBalance = !isPaid;
  } else if (!isDebt) {
    reopensBalance = round2(target.data.balance + (data.toAmount ?? data.amount)) > 0;
  }
  const schedule: RepaymentSchedule | undefined = target.data.repaymentSchedule;
  if (schedule?.id === reference.scheduleId && schedule.settled[reference.day] === transactionId) {
    const settled = { ...schedule.settled };
    delete settled[reference.day];
    const next = { ...schedule, settled };
    if (reopensBalance) delete next.completed;
    patch.repaymentSchedule = next;
  }
  return Object.keys(patch).length ? { ref, patch } : null;
}
