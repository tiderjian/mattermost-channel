/**
 * Minimal RFC 6455 WebSocket client built on node:http / node:https.
 *
 * Why not the global WebSocket: we need an explicit Origin header (Mattermost may enforce
 * allowed origins), client-side ping/pong heartbeat for dead-connection detection, and a
 * zero-dependency module the kernel plugin can load without its own node_modules.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;
const DEFAULT_PING_INTERVAL_MS = 25000;
const DEFAULT_PONG_TIMEOUT_MS = 10000;

export interface WsCloseInfo {
  code?: number;
  reason?: string;
  error?: string;
}

export interface MiniWsOptions {
  url: string;
  headers?: Record<string, string>;
  handshakeTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  onOpen?: () => void;
  onText?: (text: string) => void;
  onClose?: (info: WsCloseInfo) => void;
}

export class MiniWsClient {
  private socket?: Duplex;
  private req?: http.ClientRequest;
  private buf: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private opened = false;
  private closed = false;
  private closeInfo?: WsCloseInfo;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;

  private readonly opts: MiniWsOptions;

  constructor(opts: MiniWsOptions) {
    this.opts = opts;
  }

  connect(): void {
    if (this.closed) return;
    let url: URL;
    try {
      url = new URL(this.opts.url);
    } catch {
      this.finish({ error: '无效的 WebSocket 地址' });
      return;
    }
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    const key = crypto.randomBytes(16).toString('base64');
    const headers: Record<string, string> = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...this.opts.headers,
    };
    const requestFn = secure ? https.request : http.request;
    const req = requestFn({
      hostname: url.hostname,
      port: url.port ? Number(url.port) : secure ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      headers,
    });
    this.req = req;
    this.handshakeTimer = setTimeout(() => {
      if (!this.opened) {
        try {
          req.destroy(new Error('handshake timeout'));
        } catch {
          // ignore
        }
        this.finish({ error: 'WebSocket 握手超时' });
      }
    }, this.opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.handshakeTimer.unref?.();

    req.on('upgrade', (res, socket, head) => {
      if (this.closed) {
        socket.destroy();
        return;
      }
      const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        this.finish({ error: `WebSocket 握手失败（HTTP ${res.statusCode ?? 0}）` });
        return;
      }
      this.clearHandshakeTimer();
      this.opened = true;
      this.socket = socket;
      socket.on('data', (chunk: Buffer) => this.feed(chunk));
      socket.on('close', () => this.finish(this.closeInfo ?? { code: 1006, error: '连接已关闭' }));
      socket.on('error', (err: Error) => this.finish({ error: err.message || 'socket error' }));
      this.startHeartbeat();
      try {
        this.opts.onOpen?.();
      } catch {
        // A throwing callback must not break the socket bookkeeping.
      }
      if (head && head.length > 0) this.feed(head);
    });
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (body.length < 512) body += chunk;
      });
      res.on('end', () => {
        const detail = body.trim() ? `：${body.trim().slice(0, 200)}` : '';
        this.finish({ error: `WebSocket 握手失败（HTTP ${res.statusCode ?? 0}）${detail}` });
      });
    });
    req.on('error', (err) => this.finish({ error: err.message || 'request error' }));
    req.end();
  }

  sendText(text: string): boolean {
    if (this.closed || !this.socket) return false;
    return this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason.slice(0, 100), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendFrame(0x8, payload);
    this.finish({ code, reason });
    this.destroySocket();
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
  }

  private startHeartbeat(): void {
    const interval = this.opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      const ok = this.sendFrame(0x9, Buffer.from(String(Date.now())));
      if (!ok) return;
      if (!this.pongTimer) {
        this.pongTimer = setTimeout(() => {
          this.finish({ code: 1006, error: '心跳超时（未收到 pong）' });
          this.destroySocket();
        }, this.opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS);
        this.pongTimer.unref?.();
      }
    }, interval);
    this.pingTimer.unref?.();
  }

  private touch(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private destroySocket(): void {
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    try {
      this.req?.destroy();
    } catch {
      // ignore
    }
  }

  private finish(info: WsCloseInfo): void {
    if (this.closed) return;
    this.closed = true;
    this.closeInfo = info;
    this.clearHandshakeTimer();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
    try {
      this.opts.onClose?.(info);
    } catch {
      // ignore callback errors
    }
  }

  private feed(chunk: Buffer): void {
    if (this.closed) return;
    this.touch();
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.failProtocol('frame too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME_BYTES) {
        this.failProtocol('frame too large');
        return;
      }
      let maskKey: Buffer | undefined;
      if (masked) {
        if (this.buf.length < offset + 4) return;
        maskKey = this.buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buf.length < offset + len) return;
      let payload = this.buf.subarray(offset, offset + len);
      if (masked && maskKey) {
        const copy = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) copy[i] = payload[i]! ^ maskKey[i & 3]!;
        payload = copy;
      }
      this.buf = this.buf.subarray(offset + len);
      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  private failProtocol(reason: string): void {
    this.finish({ code: 1002, error: reason });
    this.destroySocket();
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x0) {
      if (this.fragmentOpcode === 0) return;
      this.fragments.push(payload);
      if (!fin) return;
      const complete = Buffer.concat(this.fragments);
      const op = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentOpcode = 0;
      if (op === 0x1) this.deliverText(complete);
      return;
    }
    if (opcode === 0x1) {
      if (fin) {
        this.deliverText(payload);
      } else {
        this.fragmentOpcode = 0x1;
        this.fragments = [payload];
      }
      return;
    }
    if (opcode === 0x2) {
      if (!fin) {
        this.fragmentOpcode = 0x2;
        this.fragments = [payload];
      }
      return;
    }
    if (opcode === 0x8) {
      let code: number | undefined;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.sendFrame(0x8, payload.subarray(0, 2));
      this.finish({ code, reason });
      this.destroySocket();
      return;
    }
    if (opcode === 0x9) {
      this.sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) {
      this.touch();
    }
  }

  private deliverText(payload: Buffer): void {
    try {
      this.opts.onText?.(payload.toString('utf8'));
    } catch {
      // ignore callback errors
    }
  }

  private sendFrame(opcode: number, payload: Buffer): boolean {
    const socket = this.socket;
    if (!socket || this.closed || socket.destroyed) return false;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!;
    try {
      socket.write(Buffer.concat([header, mask, masked]));
      return true;
    } catch (err) {
      this.finish({ error: err instanceof Error ? err.message : String(err) });
      this.destroySocket();
      return false;
    }
  }
}
