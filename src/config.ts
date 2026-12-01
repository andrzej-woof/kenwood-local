import { existsSync, readFileSync } from 'node:fs';

// Minimal .env loader, so there is no dependency and no Node flag to remember.
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const env = process.env;
const str = (k: string, d: string) => (env[k] ? env[k]! : d);
const bool = (k: string, d: boolean) => (env[k] ? /^(1|true|yes|on)$/i.test(env[k]!) : d);

export const config = {
  passthrough: bool('PASSTHROUGH', true),
  blockFirmware: bool('BLOCK_FIRMWARE', true),
  wsHost: str('WS_HOST', 'events-shards2.getdrop.io'),
  devicePort: Number(str('DEVICE_PORT', '8443')),
  apiHost: str('API_HOST', '127.0.0.1'),
  apiPort: Number(str('API_PORT', '8080')),
  apiToken: str('API_TOKEN', ''),
  setPageAction: /^back$/i.test(str('SET_PAGE_ACTION', 'close').trim()) ? 'back' as const : 'close' as const,
  setPageInstant: bool('SET_PAGE_INSTANT', false),
  cert: str('TLS_CERT', 'cert.pem'),
  key: str('TLS_KEY', 'key.pem'),
  mqttUrl: str('MQTT_URL', ''),
  mqttUsername: str('MQTT_USERNAME', ''),
  mqttPassword: str('MQTT_PASSWORD', ''),
  mqttPrefix: str('MQTT_PREFIX', 'kenwood').replace(/\/$/, ''),
  mqttDiscovery: bool('MQTT_HA_DISCOVERY', false),
  upstreamDns: str('UPSTREAM_DNS', '1.1.1.1,8.8.8.8').split(',').map((x) => x.trim()).filter((x) => x && x !== 'system'),
  upstreamApi: str('UPSTREAM_API', 'https://api.getdrop.io').replace(/\/$/, ''),
};
