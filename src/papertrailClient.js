/**
 * Papertrail / SolarWinds Observability API client for log searching.
 *
 * Speaks two dialects:
 *   - 'legacy'     → classic Papertrail v1 (X-Papertrail-Token, /events/search.json, events[])
 *   - 'solarwinds' → SolarWinds Observability (Authorization: Bearer, /logs, logs[])
 *
 * Mode is chosen by config.papertrail.authMode (or auto-detected from the
 * base URL when set to 'auto'). The client normalizes both dialects into
 * a common { events: [...] } shape so callers don't have to branch.
 */

import fetch from 'node-fetch';
import { config, resolveAuthMode } from './config.js';

class PapertrailClient {
  constructor(apiToken = config.papertrail.apiToken, options = {}) {
    this.apiToken = apiToken;
    this.baseUrl = options.baseUrl || config.papertrail.baseUrl;
    this.timeout = config.papertrail.timeout;
    this.maxRetries = config.papertrail.maxRetries;
    this.authMode = options.authMode || resolveAuthMode();
  }

  /**
   * Build the dialect-appropriate auth header for an outgoing request.
   */
  buildAuthHeaders() {
    if (this.authMode === 'solarwinds') {
      return { Authorization: `Bearer ${this.apiToken}` };
    }
    return { 'X-Papertrail-Token': this.apiToken };
  }

  /**
   * Make authenticated request and return parsed JSON + metadata.
   */
  async makeRequest(endpoint, options = {}) {
    const url = `${this.baseUrl}${endpoint}`;

    const requestOptions = {
      method: 'GET',
      headers: {
        ...this.buildAuthHeaders(),
        Accept: 'application/json',
        'User-Agent': `${config.mcp.name}/${config.mcp.version}`,
        ...options.headers
      },
      timeout: this.timeout,
      ...options
    };

    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        const requestStart = Date.now();
        console.log(`API request to: ${url} (mode: ${this.authMode})`);

        const response = await fetch(url, requestOptions);
        const responseTime = Date.now() - requestStart;

        console.log(`Response status: ${response.status} (${responseTime}ms)`);

        if (!response.ok) {
          const errorText = await response.text();
          console.log('Response body (error):', errorText);
          throw new Error(
            `${this.authMode === 'solarwinds' ? 'SolarWinds Observability' : 'Papertrail'} API error (${response.status}): ${errorText}`
          );
        }

        const responseData = await response.json();
        const responseBodyCopy = JSON.parse(JSON.stringify(responseData));

        responseData._metadata = {
          url,
          status: response.status,
          responseTime,
          timestamp: new Date().toISOString(),
          headers: Object.fromEntries(response.headers.entries()),
          responseBody: responseBodyCopy,
          authMode: this.authMode
        };

        return responseData;
      } catch (error) {
        lastError = error;
        console.warn(`Request attempt ${attempt} failed:`, error.message);

        if (attempt < this.maxRetries) {
          const delay = Math.pow(2, attempt - 1) * 1000;
          await this.sleep(delay);
        }
      }
    }

    throw new Error(`Failed after ${this.maxRetries} attempts: ${lastError.message}`);
  }

  /**
   * Search logs. Returns a normalized result regardless of upstream dialect:
   *   { success, events[], total, query, timeRange, metadata, _metadata }
   *
   * Each event has a stable shape:
   *   { id, received_at, message, hostname, program, severity, source }
   */
  async searchLogs(query, options = {}) {
    try {
      const result =
        this.authMode === 'solarwinds'
          ? await this.searchLogsSolarWinds(query, options)
          : await this.searchLogsLegacy(query, options);

      return {
        success: true,
        events: result.events,
        total: result.events.length,
        query,
        timeRange: result.timeRange,
        metadata: {
          searchTime: new Date().toISOString(),
          limit: options.limit || 100,
          authMode: this.authMode,
          pageInfo: result.pageInfo
        },
        _metadata: result._metadata
      };
    } catch (error) {
      console.error('Error searching logs:', error);
      return {
        success: false,
        error: error.message,
        events: [],
        total: 0,
        query
      };
    }
  }

  async searchLogsLegacy(query, options) {
    const minTimeUnix = options.minTime || this.getDefaultMinTimeUnix();
    const maxTimeUnix = options.maxTime || this.getDefaultMaxTimeUnix();

    const params = new URLSearchParams({
      q: query,
      min_time: minTimeUnix,
      max_time: maxTimeUnix,
      limit: options.limit || 100,
      ...(options.system_id && { system_id: options.system_id }),
      ...(options.group_id && { group_id: options.group_id })
    });

    const endpoint = `/events/search.json?${params}`;
    const raw = await this.makeRequest(endpoint);

    return {
      events: (raw.events || []).map((e) => this.normalizeLegacyEvent(e)),
      timeRange: { minTime: minTimeUnix, maxTime: maxTimeUnix },
      _metadata: raw._metadata,
      pageInfo: { min_id: raw.min_id, max_id: raw.max_id }
    };
  }

  async searchLogsSolarWinds(query, options) {
    const minTimeUnix = options.minTime || this.getDefaultMinTimeUnix();
    const maxTimeUnix = options.maxTime || this.getDefaultMaxTimeUnix();

    const params = new URLSearchParams({
      filter: query,
      startTime: new Date(minTimeUnix * 1000).toISOString(),
      endTime: new Date(maxTimeUnix * 1000).toISOString(),
      pageSize: options.limit || 100,
      ...(options.system_id && { entityId: options.system_id }),
      ...(options.group_id && { group: options.group_id })
    });

    const endpoint = `/logs?${params}`;
    const raw = await this.makeRequest(endpoint);

    return {
      events: (raw.logs || []).map((l) => this.normalizeSolarWindsLog(l)),
      timeRange: { minTime: minTimeUnix, maxTime: maxTimeUnix },
      _metadata: raw._metadata,
      pageInfo: raw.pageInfo
    };
  }

  normalizeLegacyEvent(event) {
    return {
      id: event.id,
      received_at: event.received_at,
      message: event.message,
      hostname: event.hostname,
      program: event.program,
      severity: event.severity,
      source: {
        ip: event.source_ip,
        name: event.source_name,
        id: event.source_id
      }
    };
  }

  normalizeSolarWindsLog(log) {
    return {
      id: log.id,
      received_at: log.time,
      message: log.message,
      hostname: log.hostname,
      program: log.program,
      severity: log.severity,
      source: { ip: null, name: log.hostname, id: null }
    };
  }

  /**
   * List log sources / systems.
   * Legacy: /systems.json — SolarWinds doesn't expose an equivalent over
   * this token scope, so we return an empty list in that mode.
   */
  async getSystems() {
    if (this.authMode === 'solarwinds') {
      return {
        success: true,
        systems: [],
        note: 'SolarWinds Observability does not expose Papertrail-style systems via this API'
      };
    }
    try {
      const result = await this.makeRequest('/systems.json');
      return { success: true, systems: result || [] };
    } catch (error) {
      console.error('Error fetching systems:', error);
      return { success: false, error: error.message, systems: [] };
    }
  }

  async getGroups() {
    if (this.authMode === 'solarwinds') {
      return {
        success: true,
        groups: [],
        note: 'SolarWinds Observability does not expose Papertrail-style groups via this API'
      };
    }
    try {
      const result = await this.makeRequest('/groups.json');
      return { success: true, groups: result || [] };
    } catch (error) {
      console.error('Error fetching groups:', error);
      return { success: false, error: error.message, groups: [] };
    }
  }

  /**
   * Probe the API surface across known auth/endpoint combinations.
   * Useful for first-time configuration to figure out which dialect a
   * given token belongs to.
   */
  async testConnection() {
    const attempts = [
      {
        name: 'SolarWinds Observability (Bearer)',
        authHeaders: { Authorization: `Bearer ${this.apiToken}` },
        endpoint: '/logs?pageSize=1'
      },
      {
        name: 'Legacy Papertrail (X-Papertrail-Token)',
        authHeaders: { 'X-Papertrail-Token': this.apiToken },
        endpoint: '/events/search.json?q=*&limit=1'
      },
      {
        name: 'Legacy Papertrail (Basic auth)',
        authHeaders: {
          Authorization: `Basic ${Buffer.from(`${this.apiToken}:`).toString('base64')}`
        },
        endpoint: '/events/search.json?q=*&limit=1'
      }
    ];

    for (const attempt of attempts) {
      try {
        console.log(`Trying: ${attempt.name}`);
        await this.makeRequestWithAuth(attempt.endpoint, attempt.authHeaders);
        return {
          success: true,
          message: `Connected via ${attempt.name} on ${attempt.endpoint}`,
          authMethod: attempt.name,
          endpoint: attempt.endpoint
        };
      } catch (error) {
        console.log(`  Failed: ${error.message}`);
      }
    }

    return {
      success: false,
      error: 'All authentication methods and endpoints failed',
      message: 'Could not connect to the API with any known combination'
    };
  }

  async makeRequestWithAuth(endpoint, authHeaders) {
    const url = `${this.baseUrl}${endpoint}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...authHeaders,
        Accept: 'application/json',
        'User-Agent': `${config.mcp.name}/${config.mcp.version}`
      },
      timeout: this.timeout
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API error (${response.status}): ${errorText}`);
    }
    return response.json();
  }

  /**
   * Default search window: last 30 days, expressed as Unix seconds.
   * Both dialects internally agree on this canonical form; the SolarWinds
   * path converts to ISO 8601 at request time.
   */
  getDefaultMinTimeUnix() {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    return Math.floor(thirtyDaysAgo.getTime() / 1000);
  }

  getDefaultMaxTimeUnix() {
    return Math.floor(Date.now() / 1000);
  }

  // Kept for backwards compatibility with searchLogs.js
  getDefaultMinTime() {
    return this.getDefaultMinTimeUnix();
  }

  getDefaultMaxTime() {
    return this.getDefaultMaxTimeUnix();
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  formatTime(date) {
    return Math.floor(date.getTime() / 1000);
  }
}

export default PapertrailClient;
