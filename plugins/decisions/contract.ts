import { decisionProtocol } from "../../shared/decision-request/protocol.ts";
import { decisionsPlugin } from "./plugin.ts";

export const decisions = decisionProtocol(decisionsPlugin);
