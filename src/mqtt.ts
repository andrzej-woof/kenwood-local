// Optional MQTT bridge. Enabled by setting MQTT_URL.
//
//   <prefix>/connected       "true" / "false", retained (also "false" if this server dies)
//   <prefix>/status          the mixer's merged status as JSON, retained
//   <prefix>/message         every raw message from the mixer
//   <prefix>/reply           outcome of each command received over MQTT
//
//   <prefix>/programme/set   payload = settings, e.g. {"time":600,"speed":6}
//   <prefix>/cancel          any payload
//   <prefix>/command         payload = any JSON message with a "command" field
import mqtt from 'mqtt';
import { config } from './config.js';
import { hub, type LogEntry } from './hub.js';

export function startMqtt() {
  if (!config.mqttUrl) return;
  const p = config.mqttPrefix;
  const client = mqtt.connect(config.mqttUrl, {
    username: config.mqttUsername || undefined,
    password: config.mqttPassword || undefined,
    will: { topic: `${p}/connected`, payload: 'false', retain: true, qos: 1 },
  });

  let lastStatus = '';
  let lastConnected = '';
  let lastError = '';
  let discoveredFor: string | null = null;

  const publishState = () => {
    if (!client.connected) return;
    const connected = String(hub.connected);
    if (connected !== lastConnected) {
      lastConnected = connected;
      client.publish(`${p}/connected`, connected, { retain: true, qos: 1 });
    }
    const status = JSON.stringify(hub.status);
    if (status !== lastStatus && status !== '{}') {
      lastStatus = status;
      client.publish(`${p}/status`, status, { retain: true });
    }
    if (config.mqttDiscovery && hub.nativeId && discoveredFor !== hub.nativeId) {
      discoveredFor = hub.nativeId;
      announce(client, p, hub.nativeId);
    }
  };

  client.on('connect', () => {
    hub.add('info', `MQTT connected to ${config.mqttUrl}, topics under ${p}/`);
    client.subscribe([`${p}/programme/set`, `${p}/cancel`, `${p}/command`]);
    lastStatus = '';
    lastConnected = '';
    lastError = '';
    publishState();
  });
  // The client retries every second; report a problem once, not once per attempt.
  client.on('error', (e) => {
    if (e.message !== lastError) hub.add('info', `MQTT error: ${e.message} (retrying)`);
    lastError = e.message;
  });

  client.on('message', async (topic, payload) => {
    const reply = (body: unknown) => client.publish(`${p}/reply`, JSON.stringify(body));
    try {
      const what = topic.slice(p.length + 1);
      const body = what === 'cancel' ? {} : JSON.parse(payload.toString() || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('payload must be a JSON object');
      const command = what === 'programme/set' ? { command: 'setProgramme', settings: body }
        : what === 'cancel' ? { command: 'cancelProgramme' }
        : body;
      reply(await hub.send(command));
    } catch (e) {
      reply({ error: (e as Error).message });
    }
  });

  hub.on('state', publishState);
  hub.on('log', (entry: LogEntry) => {
    if (entry.source === 'device' && client.connected) client.publish(`${p}/message`, entry.text);
  });
}

/** Home Assistant MQTT discovery: a few sensors, grouped as one device. */
function announce(client: mqtt.MqttClient, prefix: string, nativeId: string) {
  const id = `kenwood_${nativeId.toLowerCase()}`;
  const base = {
    state_topic: `${prefix}/status`,
    availability_topic: `${prefix}/connected`,
    payload_available: 'true',
    payload_not_available: 'false',
    device: { identifiers: [id], name: 'Cooking Chef XL', manufacturer: 'Kenwood', model: 'KCL95' },
  };
  const sensors: Array<[string, string, Record<string, unknown>]> = [
    ['bowlTemperature', 'Bowl temperature', { device_class: 'temperature', unit_of_measurement: '°C' }],
    ['temperatureSetting', 'Target temperature', { device_class: 'temperature', unit_of_measurement: '°C' }],
    ['remainingTime', 'Time left', { device_class: 'duration', unit_of_measurement: 's' }],
    ['speedSetting', 'Speed', {}],
  ];
  for (const [key, name, extra] of sensors) {
    client.publish(`homeassistant/sensor/${id}/${key}/config`, JSON.stringify({
      ...base, ...extra, name, unique_id: `${id}_${key}`,
      value_template: `{{ value_json.${key} | default(None) }}`,
    }), { retain: true });
  }
}
