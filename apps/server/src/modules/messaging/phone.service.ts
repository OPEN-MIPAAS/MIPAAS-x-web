/**
 * Phone delivery for one-time codes and short account updates, over SMS or WhatsApp.
 *
 * PHONE_BACKEND:
 *   off      (default) nothing is sent; the phone features are hidden
 *   console  development: this API generates and checks the codes and logs them; nothing leaves the machine
 *   twilio   Twilio Verify for codes and Twilio Messaging for updates (TWILIO_* settings)
 * PHONE_CHANNEL is sms (default) or whatsapp.
 *
 * Numbers must be E.164 (+<country code><number>). Updates say that something happened and link to
 * the app; they never carry clinical detail.
 */
import type { Config } from '../../config/env.ts';
import { AppError } from '../../lib/errors.ts';
import * as twilio from './twilio.ts';

const E164 = /^\+[1-9]\d{7,14}$/u;

export interface PhoneService {
  readonly channel: twilio.Channel;
  enabled(): boolean;
  usesLocalCodes(): boolean;
  canSendUpdates(): boolean;
  startVerification(phone: string): Promise<void>;
  checkVerification(phone: string, code: string): Promise<boolean>;
  sendText(phone: string, body: string): Promise<void>;
}

interface Log {
  info(obj: object, msg: string): void;
}

/**
 * E.164 form of a typed number (spaces, dashes, dots and brackets removed; a leading 00 becomes +),
 * or null. A country code is required: guessing one would send a code to a stranger.
 */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let cleaned = raw.trim().replace(/[\s().-]/gu, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }
  return E164.test(cleaned) ? cleaned : null;
}


export function maskPhone(phone: string): string {
  return phone.length > 6 ? `${phone.slice(0, 3)}${'*'.repeat(phone.length - 6)}${phone.slice(-3)}` : '***';
}


export function createPhoneService(config: Config, log: Log): PhoneService {
  const settings: twilio.TwilioSettings = {
    accountSid: config.TWILIO_ACCOUNT_SID,
    authToken: config.TWILIO_AUTH_TOKEN,
    verifyServiceSid: config.TWILIO_VERIFY_SERVICE_SID,
    messagingServiceSid: config.TWILIO_MESSAGING_SERVICE_SID,
    smsFrom: config.TWILIO_SMS_FROM,
    whatsappFrom: config.TWILIO_WHATSAPP_FROM,
  };
  const backend = config.PHONE_BACKEND;
  const channel = config.PHONE_CHANNEL;
  const unavailable = (): AppError =>
    new AppError("Phone codes aren't available right now.", 503, 'messaging_unavailable');

  return {
    channel,
    enabled: () => backend === 'console' || (backend === 'twilio' && twilio.twilioConfigured(settings)),
    usesLocalCodes: () => backend === 'console',
    canSendUpdates: () =>
      backend === 'console' || (backend === 'twilio' && twilio.twilioCanSendUpdates(settings, channel)),

    async startVerification(phone) {
      if (backend !== 'twilio' || !twilio.twilioConfigured(settings)) {
        throw unavailable();
      }
      await twilio.startVerification(settings, phone, channel);
    },

    async checkVerification(phone, code) {
      if (backend !== 'twilio' || !twilio.twilioConfigured(settings)) {
        throw unavailable();
      }
      return twilio.checkVerification(settings, phone, code);
    },

    async sendText(phone, body) {
      if (backend === 'console') {
        log.info({ channel, to: maskPhone(phone), body }, 'phone_message_console');
        return;
      }
      if (backend === 'twilio' && twilio.twilioCanSendUpdates(settings, channel)) {
        await twilio.sendText(settings, phone, body, channel);
      }
    },
  };
}
