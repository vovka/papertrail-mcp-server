/**
 * SolarWinds Observability log client.
 *
 * Papertrail accounts migrated to SolarWinds Observability serve logs from
 * api.<region>.cloud.solarwinds.com/v1/logs with a Bearer token, not from
 * papertrailapp.com/api/v1/events/search.json. The query shape differs too
 * (filter/startTime/endTime/pageSize vs q/min_time/max_time/limit), so this
 * mirrors PapertrailClient's public surface instead of reusing it.
 */

import fetch from "node-fetch";
import { config } from "./config.js";

// SWO reports severity as a name; the formatter expects syslog numbers.
const SEVERITY_TO_SYSLOG = {
  EMERGENCY: 0,
  ALERT: 1,
  CRITICAL: 2,
  ERROR: 3,
  ERR: 3,
  WARNING: 4,
  WARN: 4,
  NOTICE: 5,
  INFO: 6,
  DEBUG: 7,
};

const MAX_PAGE_SIZE = 1000;

class SolarwindsClient {
  constructor(apiToken = config.papertrail.apiToken) {
    this.apiToken = apiToken;
    this.baseUrl = config.papertrail.baseUrl.replace(/\/+$/, "");
    this.timeout = config.papertrail.timeout;
    this.maxRetries = config.papertrail.maxRetries;
    // Backstop for the backward scan; a wide window over a quiet filter can
    // otherwise walk hundreds of empty slices.
    this.maxPages = Number(process.env.SWO_MAX_PAGES || 300);
  }

  async makeRequest(path, searchParams = {}) {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(searchParams)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      const requestStart = Date.now();
      try {
        console.log(`SolarWinds API request: ${url.toString()}`);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeout);

        let response;
        try {
          response = await fetch(url, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${this.apiToken}`,
              Accept: "application/json",
              "User-Agent": `${config.mcp.name}/${config.mcp.version}`,
            },
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        const responseTime = Date.now() - requestStart;

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(
            `SolarWinds API error (${response.status}): ${errorText}`,
          );
        }

        const data = await response.json();
        return {
          data,
          responseTime,
          status: response.status,
          url: url.toString(),
        };
      } catch (error) {
        lastError = error;
        console.warn(`Request attempt ${attempt} failed: ${error.message}`);
        // 4xx are deterministic; retrying just burns the rate limit.
        if (/API error \(4\d\d\)/.test(error.message)) break;
        if (attempt < this.maxRetries) {
          await this.sleep(Math.pow(2, attempt - 1) * 1000);
        }
      }
    }

    throw new Error(`Failed after retries: ${lastError.message}`);
  }

  /**
   * SWO caps a page below the tool's 1000-event ceiling, so walk skipToken
   * pages until the caller's limit is met or the pages run out.
   */
  async searchLogs(query, options = {}) {
    const minTime = options.minTime || this.getDefaultMinTime();
    const maxTime = options.maxTime || this.getDefaultMaxTime();
    const limit = Math.min(options.limit || 100, MAX_PAGE_SIZE);

    try {
      const events = [];
      let path = "/logs";
      let params = {
        filter: query,
        startTime: new Date(minTime * 1000).toISOString(),
        endTime: new Date(maxTime * 1000).toISOString(),
        pageSize: Math.min(limit, MAX_PAGE_SIZE),
        ...(options.group_id && { group: options.group_id }),
        ...(options.system_id && { entityId: options.system_id }),
      };

      let totalResponseTime = 0;
      let lastStatus = null;
      let lastUrl = null;
      let firstBody = null;
      let seenToken = null;
      let pages = 0;

      // SWO scans backward in time slices and returns EMPTY pages (still with a
      // continuation token) for slices that hold no match. Stopping on an empty
      // page silently truncates any wide query to nothing, so only a missing or
      // non-advancing token ends the walk.
      while (events.length < limit && pages < this.maxPages) {
        const { data, responseTime, status, url } = await this.makeRequest(
          path,
          params,
        );
        pages++;
        totalResponseTime += responseTime;
        lastStatus = status;
        lastUrl = url;
        if (!firstBody) firstBody = data;

        events.push(...(data.logs || []).map((entry) => this.parseEvent(entry)));

        const nextPage = data.pageInfo?.nextPage;
        if (!nextPage) break;

        const parsed = new URL(nextPage, `${this.baseUrl}/`);
        const token = parsed.searchParams.get("skipToken");
        if (token && token === seenToken) break;
        seenToken = token;

        path = parsed.pathname.replace(/^\/v\d+/, "");
        params = Object.fromEntries(parsed.searchParams.entries());
      }

      if (pages >= this.maxPages) {
        console.warn(
          `Stopped at maxPages=${this.maxPages}; results may be incomplete.`,
        );
      }

      const trimmed = events.slice(0, limit);

      return {
        success: true,
        events: trimmed,
        total: trimmed.length,
        query,
        timeRange: { minTime, maxTime },
        metadata: { searchTime: new Date().toISOString(), limit },
        _metadata: {
          url: lastUrl,
          status: lastStatus,
          responseTime: totalResponseTime,
          timestamp: new Date().toISOString(),
          responseBody: firstBody,
        },
      };
    } catch (error) {
      console.error(`Error searching SolarWinds logs: ${error.message}`);
      return {
        success: false,
        error: error.message,
        events: [],
        total: 0,
        query,
      };
    }
  }

  async testConnection() {
    try {
      await this.makeRequest("/logs", { pageSize: 1 });
      return {
        success: true,
        message: "Successfully connected to SolarWinds Observability logs API",
        endpoint: `${this.baseUrl}/logs`,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  parseEvent(entry) {
    return {
      id: entry.id,
      received_at: entry.time,
      message: entry.message,
      hostname: entry.hostname,
      program: entry.program,
      severity: SEVERITY_TO_SYSLOG[String(entry.severity).toUpperCase()] ?? 6,
    };
  }

  getDefaultMinTime() {
    return Math.floor((Date.now() - 60 * 60 * 1000) / 1000);
  }

  getDefaultMaxTime() {
    return Math.floor(Date.now() / 1000);
  }

  formatTime(date) {
    return Math.floor(date.getTime() / 1000);
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export default SolarwindsClient;
