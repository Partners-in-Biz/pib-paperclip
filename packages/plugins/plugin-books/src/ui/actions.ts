/**
 * The single UI action entry point for Books & KDP.
 * `useBooksAction` wraps `usePluginAction` with `withRefusal` so RBAC refusals throw cleanly.
 * `useAccessMe` calls the access guard's `access.me` action for `useAccess`.
 */
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import { withRefusal } from "@partnersinbiz/pib-plugin-ui";

export const useBooksAction = withRefusal(usePluginAction);

/** The guard's `access.me` action, for `useAccess`. */
export const useAccessMe = () => usePluginAction("access.me");
