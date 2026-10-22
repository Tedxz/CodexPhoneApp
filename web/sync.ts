import { LiveReadError } from './api';
import { StaleTargetRequest } from './targets';

/** Only an ordinary subscription transport failure can fall back to history. */
export async function readLatestSnapshot<T>(
  subscribe: () => Promise<T>,
  history: () => Promise<T>,
  isCurrent: () => boolean,
  retryWrite = false,
): Promise<{ snapshot: T; historyOnly: boolean }> {
  const current = () => {
    if (!isCurrent()) throw new StaleTargetRequest();
  };
  try {
    current();
    const snapshot = await subscribe();
    current();
    return { snapshot, historyOnly: false };
  } catch (error) {
    current();
    if (retryWrite || !(error instanceof LiveReadError)) throw error;
    try {
      const snapshot = await history();
      current();
      return { snapshot, historyOnly: true };
    } catch (fallbackError) {
      current();
      throw fallbackError;
    }
  }
}
