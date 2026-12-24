// "Is a new message waiting?", for the script satchel_wake_setup gives
// assistants that can run one on a timer (Muse). See docs/A2A.md.
import { depsFromEnv, handleSignalRequest, lazyHandler } from "@jeffch4n/satchel-sdk";

export const GET = lazyHandler(() => depsFromEnv(), handleSignalRequest);
