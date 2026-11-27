import { hub } from './hub.js';
import { startApiServer } from './api.js';
import { startDeviceServer } from './device.js';
import { startMqtt } from './mqtt.js';

hub.setMaxListeners(100); // one pair of listeners per open UI tab / event stream
startDeviceServer();
startApiServer();
startMqtt();
