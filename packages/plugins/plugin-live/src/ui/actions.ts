/**
 * The one place the Live UI gets its actions (access stage A). `useLiveAction` throws `AccessRefused` with the
 * worker's message when the guard refuses. No other UI file imports `usePluginAction` (tests/access.spec.ts checks it).
 */
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { withRefusal } from "@partnersinbiz/pib-plugin-ui";

export const useLiveAction = withRefusal(usePluginAction);

/** The guard's `access.me` action, read by `useAccess`. */
export const useAccessMe = () => usePluginAction("access.me");
