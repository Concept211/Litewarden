// SPDX-License-Identifier: GPL-3.0-only
import type { AssertedCredential, CreatedCredential } from '../core/webauthn';

// Only the background worker and vault codec use the private key.
export interface Passkey {
  credentialId: string;
  keyValue: string;
  rpId: string;
  rpName?: string;
  userHandle: string;
  userName?: string;
  userDisplayName?: string;
  counter: number;
  discoverable: boolean;
  creationDate: string;
}

interface Ceremony {
  rpId?: string;
  challenge: string;
  userVerification?: UserVerificationRequirement;
  timeout?: number;
}
export interface Registration extends Ceremony {
  kind: 'create';
  rpName: string;
  userName: string;
  userDisplayName: string;
  userId: string;
  algorithms: number[];
  excludeCredentials: string[];
}
export interface Authentication extends Ceremony {
  kind: 'get';
  allowCredentials: string[];
  conditional: boolean;
}
export type PasskeyRequest = Registration | Authentication;
export type PasskeyResult = { fallback: true } | { error: 'InvalidStateError' | 'NotAllowedError' } | { created: CreatedCredential } | { asserted: AssertedCredential };

export interface PasskeyChoice {
  id: string;
  name: string;
  username: string;
  reprompt: boolean;
}
export interface PromptDetails {
  origin: string;
  rpId: string;
  kind: 'create' | 'get';
  username?: string;
  locked: boolean;
  verificationRequired: boolean;
  alreadySaved: boolean;
  choices: PasskeyChoice[];
}
export type PromptAction = { action: 'details' | 'cancel' | 'fallback' } | { action: 'unlock'; password: string } | { action: 'approve'; id: string | null; password?: string };
export type PromptReply = { details: PromptDetails } | { done: true } | { error: string };
