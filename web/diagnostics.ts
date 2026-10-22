import { DiagnosticLog } from '../shared/diagnostics';

// Kept in memory: diagnostics never include message content or persist credentials.
export const diagnostics = new DiagnosticLog();
