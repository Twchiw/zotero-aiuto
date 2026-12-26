import { getPref } from "../../../utils/prefs";

export function getRequestTimeoutMs(): number {
  const timeoutStr = (getPref("requestTimeout") as string) || "300000";
  const timeout = parseInt(timeoutStr) || 300000;
  return Math.max(timeout, 30000);
}
