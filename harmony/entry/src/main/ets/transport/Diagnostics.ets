import { DiagnosticLog } from '../model/Diagnostics';

// Session-local, bounded and metadata-only. No disk writes or automatic uploads.
export const diagnosticLog: DiagnosticLog = new DiagnosticLog();
