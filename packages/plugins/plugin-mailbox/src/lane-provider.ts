/** The account provider of a lane mailbox that is connected over SMTP and IMAP. Its password is in `lane_credentials`, never in `accounts.token_sealed`. */
export const LANE_PROVIDER = "imap";

export const isLaneProvider = (provider: unknown): boolean => provider === LANE_PROVIDER;
