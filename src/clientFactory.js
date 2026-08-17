/**
 * Picks the log client that matches the configured API host.
 */

import { config } from "./config.js";
import PapertrailClient from "./papertrailClient.js";
import SolarwindsClient from "./solarwindsClient.js";

function createLogClient() {
  if (/solarwinds\.com/i.test(config.papertrail.baseUrl)) {
    return new SolarwindsClient();
  }
  return new PapertrailClient();
}

export { createLogClient };
