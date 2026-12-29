import { plugin } from "@earendil-works/pi-roam/v1/web";
import { HYDRA_PANE_KEY } from "./pane-contract.ts";

export const HydraPane = plugin("rcarmo.hydra").sidePart<undefined>(HYDRA_PANE_KEY);
