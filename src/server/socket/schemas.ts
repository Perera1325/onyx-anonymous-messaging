import { z } from 'zod';
import {
  B64URL_PATTERN,
  MAX_ENVELOPE_CHARS,
  MAX_SIGNAL_CHARS,
  MEMBER_ID_PATTERN,
  ROOM_ID_PATTERN,
  TITLE_MAX_CHARS,
  TOKEN_PATTERN,
} from '../../shared/constants.js';
import { isCanonicalB64 } from '../services/keyCheck.js';
import type {
  CreatePrivateReq,
  CreatePublicReq,
  JoinPrivateReq,
  JoinPublicReq,
  KickReq,
  RoomRef,
  SendReq,
  SignalReq,
  SyncReq,
} from '../../shared/protocol.js';

/**
 * Strict runtime schemas for every client-to-server event. Unknown keys are rejected, all strings
 * are length-bounded and pattern-checked. `satisfies` ties each schema to its wire type.
 */
const roomId = z.string().regex(ROOM_ID_PATTERN);
const memberId = z.string().regex(MEMBER_ID_PATTERN);
const b64Of = (chars: number) =>
  z
    .string()
    .length(chars)
    .regex(B64URL_PATTERN)
    // Reject non-canonical encodings (spare bits set): one valid string per value.
    .refine((v) => isCanonicalB64(v, Math.floor((chars * 6) / 8)));
const publicKey = b64Of(43); // 32 bytes

export const schemas = {
  resume: z.object({ token: z.string().regex(TOKEN_PATTERN) }).strict(),
  createPrivate: z
    .object({ roomId, joinVerifier: b64Of(86), memberId })
    .strict() satisfies z.ZodType<CreatePrivateReq>,
  joinPrivate: z
    .object({ roomId, joinToken: b64Of(43), memberId })
    .strict() satisfies z.ZodType<JoinPrivateReq>,
  createPublic: z
    .object({
      title: z
        .string()
        .trim()
        .min(1)
        .max(TITLE_MAX_CHARS)
        // Printable text only: no control characters, no bidi overrides (spoofing).
        .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
      listed: z.boolean(),
      memberId,
      boxPk: publicKey,
      signPk: publicKey,
    })
    .strict() satisfies z.ZodType<CreatePublicReq>,
  joinPublic: z
    .object({ roomId, memberId, boxPk: publicKey, signPk: publicKey })
    .strict() satisfies z.ZodType<JoinPublicReq>,
  rejoinPublic: z
    .object({ roomId, memberId, boxPk: publicKey, signPk: publicKey })
    .strict() satisfies z.ZodType<JoinPublicReq>,
  roomRef: z.object({ roomId }).strict() satisfies z.ZodType<RoomRef>,
  kick: z.object({ roomId, memberId }).strict() satisfies z.ZodType<KickReq>,
  signal: z
    .object({
      roomId,
      to: memberId,
      payload: z.string().min(1).max(MAX_SIGNAL_CHARS).regex(B64URL_PATTERN),
    })
    .strict() satisfies z.ZodType<SignalReq>,
  send: z
    .object({
      roomId,
      envelope: z.string().min(1).max(MAX_ENVELOPE_CHARS).regex(B64URL_PATTERN),
    })
    .strict() satisfies z.ZodType<SendReq>,
  sync: z
    .object({ roomId, afterId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
    .strict() satisfies z.ZodType<SyncReq>,
};
