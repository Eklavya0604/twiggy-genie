import { randomBytes, randomUUID } from 'node:crypto';
import { CommerceError } from './errors.js';

export const DEMO_BANKS = [
  { id: 'HDFC Demo Bank', label: 'HDFC Demo Bank', outcome: 'SUCCESS' },
  { id: 'SBI Demo Bank', label: 'SBI Demo Bank', outcome: 'SUCCESS' },
  { id: 'ICICI Demo Bank', label: 'ICICI Demo Bank', outcome: 'SUCCESS' },
  { id: 'Fail Demo Bank', label: 'Fail Demo Bank (simulates failure)', outcome: 'FAILED' },
];

function makeTransactionId(prefix = 'TXN') {
  return `${prefix}-${randomBytes(6).toString('hex').toUpperCase()}`;
}

/**
 * Provider-agnostic PaymentService interface:
 * - createSession({ user, amount, currency, confirmationId, idempotencyKey })
 * - processPayment({ session, method, details })
 * - verifyPayment({ session, result })
 *
 * Replace createDemoPaymentService() with a real gateway adapter (e.g. Razorpay/Stripe) later.
 * Never store or log full card numbers, CVV, or PINs.
 */
export function createDemoPaymentService({ now = Date.now } = {}) {
  return {
    gateway: 'demo',

    createSession({ amount, currency = 'INR' }) {
      return {
        id: randomUUID(),
        transactionId: makeTransactionId('DEMO'),
        gateway: 'demo',
        amount,
        currency,
        status: 'PENDING',
        createdAt: now(),
      };
    },

    processPayment({ method, details = {} }) {
      const transactionId = makeTransactionId('DEMO');
      if (method === 'UPI') {
        const upiId = String(details.upi_id ?? '').trim().toLowerCase();
        if (!/^[\w.-]{2,64}@[\w.-]{2,32}$/.test(upiId)) {
          throw new CommerceError(400, 'INVALID_UPI', 'Enter a valid demo UPI ID (e.g. success@demo or fail@demo).');
        }
        if (upiId === 'fail@demo' || upiId.startsWith('fail')) {
          return {
            status: 'FAILED',
            transactionId,
            instrumentLabel: upiId,
            failureReason: 'Demo UPI payment was declined by the bank. Try success@demo or switch to Pay on Delivery.',
          };
        }
        return { status: 'SUCCESS', transactionId, instrumentLabel: upiId, failureReason: null };
      }

      if (method === 'CARD') {
        const digits = String(details.card_number ?? '').replace(/\D/g, '');
        if (digits.length < 12 || digits.length > 19) {
          throw new CommerceError(400, 'INVALID_CARD', 'Enter a dummy card number (e.g. 4242 4242 4242 4242).');
        }
        const last4 = digits.slice(-4);
        const masked = `Card •••• ${last4}`;
        if (last4 === '0002' || last4 === '0000') {
          return {
            status: 'FAILED',
            transactionId,
            instrumentLabel: masked,
            failureReason: 'Demo card declined (insufficient funds). Try 4242 4242 4242 4242 or switch to Pay on Delivery.',
          };
        }
        return { status: 'SUCCESS', transactionId, instrumentLabel: masked, failureReason: null };
      }

      if (method === 'NET_BANKING') {
        const bank = DEMO_BANKS.find(entry => entry.id === details.bank);
        if (!bank) {
          throw new CommerceError(400, 'INVALID_BANK', 'Select one of the demo banks.');
        }
        if (bank.outcome === 'FAILED') {
          return {
            status: 'FAILED',
            transactionId,
            instrumentLabel: bank.id,
            failureReason: 'Demo bank gateway timed out. Pick another bank or switch to Pay on Delivery.',
          };
        }
        return { status: 'SUCCESS', transactionId, instrumentLabel: bank.id, failureReason: null };
      }

      throw new CommerceError(400, 'INVALID_METHOD', 'Choose UPI, Card, or Net Banking.');
    },

    verifyPayment({ session, result }) {
      if (!session || !result) return { verified: false, reason: 'Missing payment verification data.' };
      if (!['SUCCESS', 'FAILED'].includes(result.status)) {
        return { verified: false, reason: 'Unexpected payment status from gateway.' };
      }
      if (!Number.isInteger(session.amount) || session.amount <= 0) {
        return { verified: false, reason: 'Invalid server payment amount.' };
      }
      return {
        verified: true,
        status: result.status,
        amount: session.amount,
        transactionId: result.transactionId,
        instrumentLabel: result.instrumentLabel,
        failureReason: result.failureReason ?? null,
      };
    },
  };
}
