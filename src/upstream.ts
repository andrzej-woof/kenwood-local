// Reaching the real cloud. When the local network's DNS points api.getdrop.io at this
// server, the system resolver is useless for that, so names are resolved by asking the
// DNS servers in UPSTREAM_DNS directly.
import dns from 'node:dns';
import https from 'node:https';
import os from 'node:os';
import type { LookupFunction } from 'node:net';
import { config } from './config.js';

const resolver = config.upstreamDns.length ? new dns.Resolver({ timeout: 3000, tries: 2 }) : null;
resolver?.setServers(config.upstreamDns);

const ownAddresses = () => Object.values(os.networkInterfaces()).flat().map((i) => i?.address);

export const lookup: LookupFunction = (hostname, options, callback) => {
  const answer = (addresses: string[]) => {
    if (options.all) callback(null, addresses.map((address) => ({ address, family: 4 })));
    else callback(null, addresses[0], 4);
  };
  const check = (err: Error | null, addresses: string[] = []) => {
    const own = ownAddresses();
    if (!err && addresses.some((a) => own.includes(a))) {
      err = new Error(`${hostname} resolves to this server; set UPSTREAM_DNS to a DNS server outside your network`);
    }
    if (!err && !addresses.length) err = new Error(`no address found for ${hostname}`);
    if (err) return callback(err as NodeJS.ErrnoException, '', 4);
    answer(addresses);
  };
  if (resolver) resolver.resolve4(hostname, check);
  else dns.lookup(hostname, { family: 4, all: true }, (err, found) => check(err, found?.map((f) => f.address)));
};

/** GET from the cloud; rejects when it cannot be reached. */
export function cloudGet(url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { lookup, timeout: 8000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, text }));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}
