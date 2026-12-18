/**
 * The name an admin last gave in the correction dialog, remembered in this browser per union
 * (localStorage), so "Your name" is not retyped when their profile has no `displayName` yet.
 * The profile's name wins when there is one. Best effort: storage that is full, disabled or
 * unavailable just means the name is asked for again.
 */
import { getActiveTenant } from '../api';

const key = () => `smartclub.resultCorrection.actorName.${getActiveTenant() ?? 'unknown'}`;

export function rememberedActorName(): string {
  try {
    return globalThis.localStorage?.getItem(key()) ?? '';
  } catch {
    return '';
  }
}

export function rememberActorName(name: string): void {
  try {
    globalThis.localStorage?.setItem(key(), name);
  } catch {
    /* storage unavailable: the name is asked for again next time */
  }
}
