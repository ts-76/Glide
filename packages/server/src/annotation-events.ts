import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export const batchEvent = 'annotation_batch.submitted';
const defaultTtlMs = 24 * 60 * 60 * 1000;
const maxSubscriptions = 32;

interface Subscription {
  id: string;
  url: string;
  secret: string;
  expires: number;
  startedAt: number;
  previousSecret?: { value: string; expires: number };
}

interface Delivery {
  key: string;
  subscriptionId: string;
  body: string;
  eventId: string;
  attempts: number;
  nextAttempt: number;
}

interface EventState {
  principal: string;
  subscriptions: Subscription[];
  deliveries: Delivery[];
  published: string[];
}

export type SendAnnotationWebhook = (url: URL, body: string, headers: Record<string, string>) =>
  Promise<{ status: number; body: string }>;

export class CallbackError extends Error {
  constructor(readonly reason: string) { super('Could not verify the webhook callback.'); }
}

function parseCallback(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new CallbackError('invalid_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) {
    throw new CallbackError('invalid_url');
  }
  return url;
}

function publicAddress(address: string) {
  try {
    const ip = ipaddr.process(address);
    if (ip.range() !== 'unicast') return false;
    // Only IPv6 global unicast space is suitable for callbacks.
    return ip.kind() === 'ipv4' || /^[23]/i.test(ip.toString());
  } catch { return false; }
}

export const sendAnnotationWebhook: SendAnnotationWebhook = async (url, body, headers) => {
  const signal = AbortSignal.timeout(10_000);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true, verbatim: true });
  if (signal.aborted) throw new CallbackError('timeout');
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
    throw new CallbackError('invalid_url');
  }
  const pinned = addresses[0];
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST',
      signal,
      agent: false,
      family: pinned.family,
      lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family),
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) res.destroy(new CallbackError('response_too_large'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
};

function decodeSigningSecret(value: string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new CallbackError('invalid_secret');
  const key = Buffer.from(value.slice(6), 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64').replace(/=+$/, '') !== value.slice(6).replace(/=+$/, '')) {
    throw new CallbackError('invalid_secret');
  }
  return key;
}

function sameText(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAnnotationEvents(options: { file: string; token: string; projectId: string; send?: SendAnnotationWebhook }) {
  const principal = createHash('sha256').update(options.token).digest('hex');
  const send = options.send ?? sendAnnotationWebhook;
  let state: EventState = { principal, subscriptions: [], deliveries: [], published: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let closed = false;
  let subscriptionQueue: Promise<unknown> = Promise.resolve();

  if (fs.existsSync(options.file)) {
    const stat = fs.lstatSync(options.file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
      throw new Error('The annotation event state must be a regular private file.');
    }
    const descriptor = fs.openSync(options.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let previous: EventState;
    try { previous = JSON.parse(fs.readFileSync(descriptor, 'utf8')) as EventState; }
    finally { fs.closeSync(descriptor); }
    if (previous.principal === principal && Array.isArray(previous.subscriptions) && Array.isArray(previous.deliveries)) {
      state = { ...previous, published: previous.published ?? [] };
    }
  }

  function commit(next: EventState) {
    const temporary = options.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, options.file);
      state = next;
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function idFor(url: string) {
    return 'sub_' + createHash('sha256').update(JSON.stringify([principal, batchEvent, url])).digest('hex');
  }

  function post(sub: Subscription, body: string, messageId: string) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secrets = [sub.secret];
    if (sub.previousSecret && sub.previousSecret.expires > Date.now()) secrets.push(sub.previousSecret.value);
    const signatures = secrets.map(secret => {
      const signature = createHmac('sha256', decodeSigningSecret(secret)).update([messageId, timestamp, body].join('.')).digest('base64');
      return 'v1,' + signature;
    });
    return send(parseCallback(sub.url), body, {
      'content-type': 'application/json',
      'webhook-id': messageId,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatures.join(' '),
      'x-mcp-subscription-id': sub.id,
    });
  }

  function schedule() {
    clearTimeout(timer);
    if (closed || running || !state.deliveries.length) return;
    const next = Math.min(...state.deliveries.map(job => job.nextAttempt));
    timer = setTimeout(() => { void deliver(); }, Math.max(0, next - Date.now()));
    timer.unref();
  }

  function remove(id: string) {
    if (!state.subscriptions.some(sub => sub.id === id)) return;
    commit({ ...state, subscriptions: state.subscriptions.filter(sub => sub.id !== id),
      deliveries: state.deliveries.filter(job => job.subscriptionId !== id) });
  }

  async function deliver() {
    if (closed || running) return;
    running = true;
    try {
      for (const job of state.deliveries.filter(item => item.nextAttempt <= Date.now())) {
        if (closed) return;
        const current = state.subscriptions.find(sub => sub.id === job.subscriptionId);
        if (!current || current.expires <= Date.now()) {
          commit({ ...state, deliveries: state.deliveries.filter(item => item.key !== job.key) });
          continue;
        }
        let status: number | undefined;
        try { status = (await post(current, job.body, job.eventId)).status; }
        catch { /* Retry with the original event ID. */ }
        if (!state.deliveries.some(item => item.key === job.key)) continue;
        if (status === 410 && state.subscriptions.includes(current)) {
          remove(current.id);
          continue;
        }
        const deliveries = state.deliveries.filter(item => item.key !== job.key);
        if (status === undefined || status < 200 || status >= 300) {
          const delay = Math.min(60_000, 1_000 * 2 ** Math.min(6, job.attempts));
          deliveries.push({ ...job, attempts: job.attempts + 1, nextAttempt: Date.now() + delay });
        }
        commit({ ...state, deliveries });
      }
    } catch {
      // A local persistence failure leaves the existing outbox intact.
      if (!closed) {
        timer = setTimeout(() => { void deliver(); }, 5000);
        timer.unref();
      }
      running = false;
      return;
    }
    running = false;
    schedule();
  }

  function manage<T>(action: () => T | Promise<T>) {
    const run = subscriptionQueue.then(action);
    subscriptionQueue = run.catch(() => undefined);
    return run;
  }

  schedule();
  return {
    subscribe(options: { url: string; secret: string; ttlMs?: number | null }) {
      return manage(async () => {
        const url = parseCallback(options.url).href;
        decodeSigningSecret(options.secret);
        const id = idFor(url);
        const now = Date.now();
        const current = state.subscriptions.find(sub => sub.id === id && sub.expires > now);
        if (!current && state.subscriptions.filter(sub => sub.expires > now).length >= maxSubscriptions) {
          throw new CallbackError('subscription_limit');
        }
        const sub: Subscription = {
          id, url, secret: options.secret, startedAt: current?.startedAt ?? now,
          expires: now + Math.min(options.ttlMs ?? defaultTtlMs, defaultTtlMs),
        };
        if (!current || current.secret !== sub.secret) {
          const challenge = randomBytes(32).toString('hex');
          try {
            const response = await post(sub, JSON.stringify({ type: 'verification', challenge }), 'verification_' + randomUUID());
            const answer = JSON.parse(response.body)?.challenge;
            if (response.status < 200 || response.status >= 300 || typeof answer !== 'string' || !sameText(challenge, answer)) {
              throw new CallbackError('challenge_failed');
            }
          } catch (error) {
            if (error instanceof CallbackError) throw error;
            throw new CallbackError(error instanceof Error && /timeout|abort/i.test(error.name) ? 'timeout' : 'challenge_failed');
          }
          if (current) sub.previousSecret = { value: current.secret, expires: now + 5 * 60 * 1000 };
        } else if (current.previousSecret?.expires && current.previousSecret.expires > now) {
          sub.previousSecret = current.previousSecret;
        }
        const subscriptions = state.subscriptions.filter(item => item.id !== id && item.expires > Date.now());
        subscriptions.push(sub);
        const deliveries = state.deliveries.filter(job => subscriptions.some(item => item.id === job.subscriptionId));
        commit({ ...state, subscriptions, deliveries });
        schedule();
        return { id, refreshBefore: new Date(sub.expires).toISOString(), cursor: null, truncated: false };
      });
    },
    unsubscribe(url: string) {
      return manage(() => {
        remove(idFor(parseCallback(url).href));
        return {};
      });
    },
    publish(batch: { id: string; createdAt: string }) {
      if (state.published.includes(batch.id)) return;
      const eventId = 'annotation-batch-' + batch.id;
      const timestamp = batch.createdAt;
      const body = JSON.stringify({ eventId, name: batchEvent, timestamp,
        data: { batchId: batch.id, projectId: options.projectId }, cursor: null });
      const additional: Delivery[] = [];
      for (const sub of state.subscriptions) {
        if (sub.expires <= Date.now() || sub.startedAt > Date.parse(timestamp)) continue;
        const key = sub.id + ':' + eventId;
        if (state.deliveries.some(job => job.key === key)) continue;
        additional.push({ key, subscriptionId: sub.id, eventId, body, attempts: 0, nextAttempt: Date.now() });
      }
      if (additional.length) {
        commit({ ...state, published: [...state.published, batch.id], deliveries: [...state.deliveries, ...additional] });
      }
      schedule();
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
