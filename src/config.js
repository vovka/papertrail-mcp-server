/**
 * Configuration management for Papertrail MCP Server
 */

import dotenv from 'dotenv';
dotenv.config();

/**
 * Get environment variable with optional default value
 */
function getEnv(key, defaultValue = undefined) {
  const value = process.env[key];
  if (value === undefined && defaultValue === undefined) {
    throw new Error(`Required environment variable ${key} is not set`);
  }
  return value || defaultValue;
}

/**
 * Server configuration
 */
const config = {
  // Server settings
  server: {
    port: parseInt(getEnv('PORT', '3001'), 10),
    host: getEnv('HOST', '0.0.0.0')
  },

  // Papertrail / SolarWinds Observability API settings
  //
  // Papertrail was acquired by SolarWinds and the API surface was migrated to
  // SolarWinds Observability. The legacy endpoint (papertrailapp.com/api/v1)
  // remains for grandfathered accounts; new and migrated accounts use the
  // SolarWinds endpoint (api.<region>.cloud.solarwinds.com/v1).
  //
  // `authMode` selects the request/response contract:
  //   - 'legacy'     → X-Papertrail-Token header, /events/search.json, events[]
  //   - 'solarwinds' → Authorization: Bearer header, /logs, logs[]
  //   - 'auto'       → infer from PAPERTRAIL_BASE_URL hostname
  papertrail: {
    apiToken: getEnv('PAPERTRAIL_API_TOKEN'),
    baseUrl: getEnv('PAPERTRAIL_BASE_URL', 'https://papertrailapp.com/api/v1'),
    authMode: getEnv('PAPERTRAIL_AUTH_MODE', 'auto'),
    timeout: 30000, // 30 seconds
    maxRetries: 3
  },

  // MCP server settings
  mcp: {
    name: getEnv('MCP_SERVER_NAME', 'papertrail-mcp'),
    version: getEnv('MCP_SERVER_VERSION', '1.0.0'),
    transport: 'sse' // Server-sent events
  },

  // Rate limiting
  rateLimit: {
    requestsPerMinute: parseInt(getEnv('RATE_LIMIT_REQUESTS_PER_MINUTE', '60'), 10),
    burst: parseInt(getEnv('RATE_LIMIT_BURST', '10'), 10)
  },

  // Logging
  logging: {
    level: getEnv('LOG_LEVEL', 'info'),
    format: getEnv('LOG_FORMAT', 'json')
  }
};

/**
 * Validate configuration on startup
 */
function validateConfig() {
  if (!config.papertrail.apiToken) {
    throw new Error('PAPERTRAIL_API_TOKEN is required');
  }

  if (config.server.port < 1 || config.server.port > 65535) {
    throw new Error('PORT must be between 1 and 65535');
  }

  if (config.rateLimit.requestsPerMinute < 1) {
    throw new Error('RATE_LIMIT_REQUESTS_PER_MINUTE must be at least 1');
  }

  const validModes = ['auto', 'legacy', 'solarwinds'];
  if (!validModes.includes(config.papertrail.authMode)) {
    throw new Error(
      `PAPERTRAIL_AUTH_MODE must be one of: ${validModes.join(', ')}`
    );
  }
}

/**
 * Resolve the effective auth mode, honoring an explicit override and
 * otherwise inferring from the base URL hostname.
 */
function resolveAuthMode() {
  if (config.papertrail.authMode !== 'auto') {
    return config.papertrail.authMode;
  }
  try {
    const host = new URL(config.papertrail.baseUrl).hostname;
    return host.includes('solarwinds.com') ? 'solarwinds' : 'legacy';
  } catch {
    return 'legacy';
  }
}

export {
  config,
  validateConfig,
  resolveAuthMode
};
