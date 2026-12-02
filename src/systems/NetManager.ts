// src/systems/NetManager.ts — ตัวจัดการต่อเน็ตของเกม (PeerJS · แบบดาว: client ต่อ host เท่านั้น)
// อยู่ระดับโมดูล (เหมือน profiles / trainingState) เพื่อให้การต่อไม่หลุดตอนฉากถูกสร้างใหม่
// ตรรกะก๊อปปี้จาก netspike/src/main.js: json + reliable:false · ping ทุก 1 วิ · ดู ICE ตั้งแต่เริ่มต่อ
// รหัสห้อง = เลข 4 หลัก · host ส่งรายชื่อห้อง + สถานะ "เริ่มแล้ว" ซ้ำทุก 1 วิ (เน็ตไม่รับประกันแพ็กเก็ต)
import { Peer } from 'peerjs';

const ROOM_PREFIX = 'phnt-';
export const NET_MAX_PLAYERS = 4;
const CONNECT_TIMEOUT_MS = 15000;
const PING_EVERY_MS = 1000;
const TYPE_EVERY_MS = 3000;
const RTT_KEEP = 300;
const SILENCE_SHOW_MS = 3000;
const LAST_ROOM_KEY = 'arena_lastroom';
const LAST_ROOM_TTL_MS = 3 * 60 * 60 * 1000; // จำห้องล่าสุดไว้ 3 ชั่วโมง
const REJOIN_HOST_TRIES = 6; // host ต่อกลับรหัสเดิมซ้ำกี่ครั้ง
const REJOIN_HOST_GAP_MS = 2000;
const RETURN_CHECK_MS = 2500; // กลับมาเห็นหน้าแล้วรอกี่ ms ค่อยตรวจว่าหลุดไหม
const RETURN_QUIET_MS = 4000; // เงียบเกินนี้หลังกลับมา = ถือว่าหลุด

export interface LastRoom {
  code: string;
  role: 'host' | 'client';
  at: number;
}
export type NetStatus = 'idle' | 'connecting' | 'online' | 'failed';
export type NetRole = 'host' | 'client' | null;

export interface RosterEntry {
  id: string;
  name: string;
  host: boolean;
}

interface PeerStats {
  id: string;
  conn: any;
  rtts: number[];
  pingSent: number;
  pongRecv: number;
  sent: number;
  recv: number;
  type: string;
  ice: string;
  cand: { host: number; srflx: number; relay: number };
  createdAt: number;
  lastRecvAt: number;
}

const STATUS_TEXT: Record<NetStatus, string> = {
  idle: 'ปิด',
  connecting: 'กำลังต่อ',
  online: 'ออนไลน์',
  failed: 'ผิดพลาด'
};

export class NetManager {
  role: NetRole = null;
  status: NetStatus = 'idle';
  roomCode: string = '';
  myId: string = '';
  lastError: string = '';
  /** รายชื่อคนในห้อง (host สร้างเอง · client รับจาก host) */
  roster: RosterEntry[] = [];
  /** host กดเริ่มแล้ว — client เห็นค่านี้แล้วพาตัวเองเข้าห้องฝึก */
  started: boolean = false;
  /** โหมดที่ host เลือกตอนเริ่ม: ห้องฝึก หรือ ออกล่า (The World) */
  mode: 'training' | 'world' = 'training';
  /** seed แมพของโหมดออกล่า — host สุ่ม ส่งให้ทุกคนผ่านรายชื่อห้อง */
  worldSeed: number = 0;
  /** ฉากตั้งไว้แสดงข้อความสั้น ๆ (toast) — ฉากต้องตั้งเป็น null ตอน SHUTDOWN */
  onLog: ((msg: string) => void) | null = null;
  /** ข้อความเกมที่ไม่ใช่ ping/pong/full/room — D2-2 ใช้รับสถานะผู้เล่น */
  onMessage: ((fromId: string, m: any) => void) | null = null;

  private peer: any = null;
  private conns = new Map<string, any>();
  private stats = new Map<string, PeerStats>();
  private names = new Map<string, string>();
  private nextNo: number = 2;
  private pingTimer: any = null;
  private typeTimer: any = null;
  private connectTimer: any = null;
  /** เลขรอบการต่อ — handler ของรอบเก่าที่ยิงมาหลังออกห้องจะถูกทิ้ง */
  private session: number = 0;
  /** ตัวกันจอดับ (Screen Wake Lock) — ไม่รองรับก็ข้าม */
  private wake: any = null;

  constructor() {
    try {
      document.addEventListener('visibilitychange', () => this.onVisibility());
    } catch (_e) { /* ปล่อยผ่าน */ }
  }
  /** จำนวนผู้เล่นในห้อง (รวมเรา) — 0 ถ้าไม่ได้อยู่ในห้อง */
  playerCount(): number {
    return this.role ? 1 + this.conns.size : 0;
  }

  /** เพื่อนที่เปิดการเชื่อมต่อแล้ว (id) */
  openPeerIds(): string[] {
    const out: string[] = [];
    for (const [id, c] of this.conns) if (c.open) out.push(id);
    return out;
  }

  // ---------------------------------------------------------------
  // จำห้องล่าสุด / ต่อกลับ
  // ---------------------------------------------------------------
  /** ห้องล่าสุดที่เคยต่อสำเร็จ (หมดอายุเอง) — ปุ่ม "ออกห้อง" ไม่ลบค่านี้ */
  getLastRoom(): LastRoom | null {
    try {
      const raw = localStorage.getItem(LAST_ROOM_KEY);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (!v || typeof v.code !== 'string' || !/^[0-9]{4}$/.test(v.code)) return null;
      if (v.role !== 'host' && v.role !== 'client') return null;
      if (typeof v.at !== 'number' || Date.now() - v.at > LAST_ROOM_TTL_MS) return null;
      return { code: v.code, role: v.role, at: v.at };
    } catch (_e) {
      return null;
    }
  }

  /** ต่อกลับห้องล่าสุด: client เข้ารหัสเดิม · host สร้างห้องรหัสเดิมซ้ำ — คืน false ถ้าไม่มีห้องให้จำ */
  rejoin(): boolean {
    const last = this.getLastRoom();
    if (!last) return false;
    if (this.role) this.leave();
    if (last.role === 'host') this.rejoinHost(last.code, 0);
    else this.joinRoom(last.code);
    return true;
  }

  private saveLast() {
    if (!this.role || !this.roomCode) return;
    try {
      localStorage.setItem(LAST_ROOM_KEY, JSON.stringify({ code: this.roomCode, role: this.role, at: Date.now() }));
    } catch (_e) { /* ปล่อยผ่าน */ }
  }

  /** host ต่อกลับรหัสเดิม — เซิร์ฟเวอร์จับคู่อาจยังถือรหัสเดิมอยู่ จึงลองซ้ำเป็นระยะ */
  private rejoinHost(code: string, retry: number) {
    this.role = 'host';
    this.status = 'connecting';
    this.lastError = '';
    this.started = false;
    this.roomCode = code;
    this.openPeer(ROOM_PREFIX + code, (e: any) => {
      if (e.type === 'unavailable-id' && retry < REJOIN_HOST_TRIES) {
        const s = this.session;
        this.destroyPeerOnly();
        setTimeout(() => {
          if (s !== this.session || this.role !== 'host') return;
          this.rejoinHost(code, retry + 1);
        }, REJOIN_HOST_GAP_MS);
        return true;
      }
      return false;
    });
  }

  private needRejoin(): boolean {
    if (this.status === 'failed') return !this.lastError.includes('ห้องเต็ม');
    if (this.role === 'client') {
      if (this.openPeerIds().length === 0) return true;
      const now = performance.now();
      for (const st of this.stats.values()) {
        if (now - st.lastRecvAt > RETURN_QUIET_MS) return true;
      }
    }
    return false;
  }

  /** กลับมาเห็นหน้าจอ: ขอกันจอดับใหม่ + รอแป๊บแล้วตรวจว่าหลุดไหม ถ้าหลุดต่อกลับเอง */
  private onVisibility() {
    if (document.hidden || !this.role) return;
    this.askWake();
    const s = this.session;
    setTimeout(() => {
      if (s !== this.session || !this.role || this.status === 'connecting') return;
      if (!this.needRejoin()) return;
      this.notice(`ต่อกลับห้อง ${this.roomCode}…`);
      this.rejoin();
    }, RETURN_CHECK_MS);
  }

  private async askWake() {
    try {
      const nav: any = navigator;
      if (!nav.wakeLock || !this.role) return;
      if (this.wake && !this.wake.released) return;
      this.wake = await nav.wakeLock.request('screen');
    } catch (_e) { /* ไม่รองรับหรือถูกปฏิเสธ — ข้าม */ }
  }

  private dropWake() {
    try {
      if (this.wake) this.wake.release();
    } catch (_e) { /* ปล่อยผ่าน */ }
    this.wake = null;
  }
  // ---------------------------------------------------------------
  // สร้างห้อง / เข้าห้อง / เริ่ม / ออก
  // ---------------------------------------------------------------
  createRoom(retry: number = 0) {
    if (this.peer && retry === 0) return;
    this.role = 'host';
    this.status = 'connecting';
    this.lastError = '';
    this.started = false;
    this.roomCode = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    this.openPeer(ROOM_PREFIX + this.roomCode, (e: any) => {
      if (e.type === 'unavailable-id' && retry < 5) {
        this.destroyPeerOnly();
        this.createRoom(retry + 1);
        return true;
      }
      return false;
    });
  }

  joinRoom(code: string) {
    if (this.peer) return;
    const c = code.trim();
    if (!/^[0-9]{4}$/.test(c)) {
      this.notice('รหัสห้องต้องเป็นเลข 4 หลัก');
      return;
    }
    this.role = 'client';
    this.status = 'connecting';
    this.lastError = '';
    this.started = false;
    this.roomCode = c;
    this.openPeer(null, null);
  }

  /** host กดเริ่ม — ประกาศให้ทุกคนพาตัวเองเข้าห้องฝึก */
  startGame(mode: 'training' | 'world' = 'training') {
    if (this.role !== 'host') return;
    this.mode = mode;
    this.worldSeed = mode === 'world' ? 1 + Math.floor(Math.random() * 999999999) : 0;
    this.started = true;
    this.sendRoom();
  }
  /** host กลับมาหน้าห้อง — รีเซ็ตสถานะเริ่มเกมเพื่อให้กดเริ่มใหม่ได้ (client เรียกไม่มีผล) */
  endGame() {
    if (this.role !== 'host') return;
    this.started = false;
    this.sendRoom();
  }
  leave() {
    this.dropWake();
    this.session++;
    this.clearTimers();
    for (const c of this.conns.values()) {
      try { c.close(); } catch (_e) { /* ปล่อยผ่าน */ }
    }
    this.destroyPeerOnly();
    this.conns.clear();
    this.stats.clear();
    this.names.clear();
    this.nextNo = 2;
    this.roster = [];
    this.mode = 'training';
    this.worldSeed = 0;
    this.started = false;
    this.role = null;
    this.status = 'idle';
    this.roomCode = '';
    this.myId = '';
    this.lastError = '';
  }

  // ---------------------------------------------------------------
  // ส่งข้อมูล (D2-2 ใช้)
  // ---------------------------------------------------------------
  /** ส่งให้ทุกคนที่ต่ออยู่ */
  broadcast(msg: any) {
    for (const [id, c] of this.conns) {
      if (!c.open) continue;
      c.send(msg);
      const st = this.stats.get(id);
      if (st) st.sent++;
    }
  }
  /** ส่งให้เพื่อนคนเดียว (id = peer id) */
  sendTo(id: string, msg: any) {
    const c = this.conns.get(id);
    if (!c || !c.open) return;
    c.send(msg);
    const st = this.stats.get(id);
    if (st) st.sent++;
  }
  /** client ส่งให้ host (host เรียกไม่มีผล) */
  sendHost(msg: any) {
    if (this.role !== 'client') return;
    for (const [id, c] of this.conns) {
      if (!c.open) continue;
      c.send(msg);
      const st = this.stats.get(id);
      if (st) st.sent++;
      return;
    }
  }

  // ---------------------------------------------------------------
  // ภายใน
  // ---------------------------------------------------------------
  private notice(msg: string) {
    console.log('[net]', msg);
    if (this.onLog) this.onLog(msg);
  }

  private dbg(msg: string) {
    console.log('[net]', msg);
  }

  private iceConfig(): any {
    return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  }

  private destroyPeerOnly() {
    if (this.peer) {
      try { this.peer.destroy(); } catch (_e) { /* ปล่อยผ่าน */ }
      this.peer = null;
    }
  }

  private clearTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.typeTimer) clearInterval(this.typeTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.pingTimer = null;
    this.typeTimer = null;
    this.connectTimer = null;
  }

  /** host: สร้างรายชื่อห้องแล้วส่งให้ทุกคน (เรียกซ้ำทุก 1 วิ + ทุกครั้งที่มีคนเข้า/ออก) */
  private sendRoom() {
    if (this.role !== 'host') return;
    const list: RosterEntry[] = [{ id: this.myId, name: 'ผู้เล่น 1', host: true }];
    for (const [id, c] of this.conns) {
      if (!c.open) continue;
      list.push({ id, name: this.names.get(id) || 'ผู้เล่น', host: false });
    }
    this.roster = list;
    this.broadcast({ t: 'room', players: list, started: this.started, mode: this.mode, seed: this.worldSeed });
  }

  private openPeer(id: string | null, onError: ((e: any) => boolean) | null) {
    const s = ++this.session;
    const opts: any = { config: this.iceConfig(), debug: 1 };
    const peer: any = id ? new Peer(id, opts) : new Peer(opts);
    this.peer = peer;

    peer.on('open', (pid: string) => {
      if (s !== this.session) return;
      this.myId = pid;
      this.dbg(`เชื่อมเซิร์ฟเวอร์จับคู่แล้ว id=${pid}`);
      this.onPeerOpen(s);
    });

    peer.on('error', (e: any) => {
      if (s !== this.session) return;
      this.dbg(`PeerJS error: ${e.type} ${e.message || ''}`);
      if (onError && onError(e)) return;
      this.status = 'failed';
      if (e.type === 'peer-unavailable') this.lastError = `ไม่พบห้อง ${this.roomCode}`;
      else if (e.type === 'unavailable-id') this.lastError = 'รหัสห้องนี้ยังถูกจองอยู่ ลองใหม่อีกครั้ง';
      else if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') this.lastError = 'ติดต่อเซิร์ฟเวอร์จับคู่ไม่ได้';
      else this.lastError = `ข้อผิดพลาด ${e.type}`;
      this.notice(this.lastError);
    });

    peer.on('disconnected', () => {
      if (s !== this.session) return;
      this.dbg('หลุดจากเซิร์ฟเวอร์จับคู่ (การเชื่อมตรงที่ต่อแล้วยังใช้ได้)');
    });

    if (this.role === 'host') {
      peer.on('connection', (conn: any) => {
        if (s !== this.session) return;
        if (this.conns.size >= NET_MAX_PLAYERS - 1) {
          conn.on('open', () => {
            conn.send({ t: 'full' });
            setTimeout(() => { try { conn.close(); } catch (_e) { /* ปล่อยผ่าน */ } }, 300);
          });
          return;
        }
        this.attachConn(conn, s);
      });
    }
  }

  private onPeerOpen(s: number) {
    if (this.role === 'host') {
      this.status = 'online';
      this.saveLast();
      this.askWake();
      this.sendRoom();
      this.startTimers();
    } else {
      const conn = this.peer.connect(ROOM_PREFIX + this.roomCode, { serialization: 'json', reliable: false });
      this.attachConn(conn, s);
      this.startTimers();
      this.connectTimer = setTimeout(() => {
        if (s !== this.session) return;
        if (this.conns.size === 0) {
          this.status = 'failed';
          this.lastError = 'ต่อไม่ติดใน 15 วินาที';
          this.notice('ต่อไม่ติดใน 15 วินาที — ดูสถานะ ICE ในแผง');
        }
      }, CONNECT_TIMEOUT_MS);
    }
  }

  private startTimers() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      for (const [id, c] of this.conns) {
        if (!c.open) continue;
        c.send({ t: 'ping', ts: performance.now() });
        const st = this.stats.get(id);
        if (st) {
          st.pingSent++;
          st.sent++;
        }
      }
      this.sendRoom(); // ส่งรายชื่อ + สถานะเริ่มซ้ำ กันแพ็กเก็ตหาย
    }, PING_EVERY_MS);
    this.typeTimer = setInterval(() => {
      for (const st of this.stats.values()) this.readType(st);
    }, TYPE_EVERY_MS);
  }

  private attachConn(conn: any, s: number) {
    const st: PeerStats = {
      id: conn.peer,
      conn,
      rtts: [],
      pingSent: 0,
      pongRecv: 0,
      sent: 0,
      recv: 0,
      type: '(ยังไม่รู้)',
      ice: '—',
      cand: { host: 0, srflx: 0, relay: 0 },
      createdAt: performance.now(),
      lastRecvAt: performance.now()
    };
    this.stats.set(conn.peer, st);
    this.watchIce(conn, st, s, 0);

    conn.on('open', () => {
      if (s !== this.session) return;
      this.conns.set(conn.peer, conn);
      this.status = 'online';
      if (this.role === 'client') {
        this.saveLast();
        this.askWake();
      }
      st.lastRecvAt = performance.now();
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      if (this.role === 'host') {
        this.names.set(conn.peer, `ผู้เล่น ${this.nextNo++}`);
        this.sendRoom();
        this.notice(`เพื่อนเข้าห้อง (${this.playerCount()}/${NET_MAX_PLAYERS})`);
      } else {
        this.notice('เข้าห้องแล้ว');
      }
      this.readType(st);
    });

    conn.on('data', (m: any) => {
      if (s !== this.session) return;
      this.onData(conn, st, m);
    });

    conn.on('close', () => {
      if (s !== this.session) return;
      this.conns.delete(conn.peer);
      this.stats.delete(conn.peer);
      if (this.role === 'client') {
        this.status = 'failed';
        this.lastError = 'host หลุด';
        this.notice('host หลุด — เล่นคนเดียวต่อได้');
      } else {
        this.names.delete(conn.peer);
        this.sendRoom();
        this.notice(`เพื่อนหลุด (${this.playerCount()}/${NET_MAX_PLAYERS})`);
      }
    });

    conn.on('error', (e: any) => {
      if (s !== this.session) return;
      this.dbg(`ข้อผิดพลาดการเชื่อมต่อ ${conn.peer}: ${e}`);
    });
  }

  private onData(conn: any, st: PeerStats, m: any) {
    st.recv++;
    st.lastRecvAt = performance.now();
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'ping':
        conn.send({ t: 'pong', ts: m.ts });
        st.sent++;
        break;
      case 'pong':
        st.pongRecv++;
        st.rtts.push(performance.now() - m.ts);
        if (st.rtts.length > RTT_KEEP) st.rtts.shift();
        break;
      case 'room':
        if (this.role === 'client' && Array.isArray(m.players)) {
          this.roster = m.players;
          this.started = m.started === true;
          this.mode = m.mode === 'world' ? 'world' : 'training';
          this.worldSeed = typeof m.seed === 'number' ? m.seed : 0;
        }
        break;
      case 'full':
        this.status = 'failed';
        this.lastError = 'ห้องเต็ม (สูงสุด 4 คน)';
        this.notice(this.lastError);
        break;
      default:
        if (this.onMessage) this.onMessage(conn.peer, m);
        break;
    }
  }

  // ดูสถานะ ICE ตั้งแต่เริ่มต่อ (ไม่รอให้เปิดสำเร็จ) — ไม่งั้นต่อไม่ติดแล้วเงียบ (บทเรียน S15)
  private watchIce(conn: any, st: PeerStats, s: number, tries: number) {
    if (s !== this.session) return;
    const pc: any = conn.peerConnection;
    if (!pc) {
      if (tries < 20) setTimeout(() => this.watchIce(conn, st, s, tries + 1), 150);
      else this.dbg(`ไม่พบ peerConnection ของ ${conn.peer}`);
      return;
    }
    st.ice = pc.iceConnectionState;
    pc.addEventListener('icecandidate', (ev: any) => {
      if (!ev.candidate) {
        this.dbg(`รวบรวม ICE จบ (${st.id.slice(-4)}): host ${st.cand.host} · srflx ${st.cand.srflx} · relay ${st.cand.relay}`);
        return;
      }
      let t: string = ev.candidate.type;
      if (!t) {
        const mm = /typ (\w+)/.exec(ev.candidate.candidate || '');
        t = mm ? mm[1] : 'unknown';
      }
      if ((st.cand as any)[t] !== undefined) (st.cand as any)[t]++;
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      st.ice = pc.iceConnectionState;
      this.dbg(`ICE ${st.id.slice(-4)}: ${pc.iceConnectionState}`);
      if (pc.iceConnectionState === 'failed' && s === this.session) {
        this.status = 'failed';
        this.lastError = 'ต่อไม่ติด: หาเส้นทางตรงไม่เจอ';
        this.notice(`${this.lastError} (srflx ${st.cand.srflx})`);
      }
    });
  }

  // อ่านว่าต่อแบบไหน (host / srflx / relay)
  private async readType(st: PeerStats) {
    const pc: any = st.conn && st.conn.peerConnection;
    if (!pc || !pc.getStats) return;
    try {
      const rep: any = await pc.getStats();
      let pair: any = null;
      rep.forEach((r: any) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = rep.get(r.selectedCandidatePairId);
      });
      if (!pair) {
        rep.forEach((r: any) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated) pair = r;
        });
      }
      if (!pair) return;
      const l = rep.get(pair.localCandidateId);
      const r2 = rep.get(pair.remoteCandidateId);
      st.type = `${l ? l.candidateType : '?'}<->${r2 ? r2.candidateType : '?'}`;
    } catch (_e) { /* ปล่อยผ่าน */ }
  }

  // ---------------------------------------------------------------
  // บรรทัดสำหรับแผงวินิจฉัย
  // ---------------------------------------------------------------
  panelLines(): string[] {
    const lines: string[] = [];
    if (!this.role) {
      lines.push('เน็ต: ปิด');
      return lines;
    }
    let head = `เน็ต: ${STATUS_TEXT[this.status]} · ${this.role === 'host' ? 'host' : 'client'} · ห้อง ${this.roomCode} · ${this.playerCount()}/${NET_MAX_PLAYERS} คน`;
    if (this.lastError) head += ` · ${this.lastError}`;
    lines.push(head);
    const now = performance.now();
    for (const st of this.stats.values()) {
      const open = this.conns.has(st.id);
      const r = this.summarize(st.rtts);
      const base = st.pingSent - 1;
      const loss = base > 0 ? (Math.max(0, base - st.pongRecv) / base) * 100 : 0;
      const quiet = now - st.lastRecvAt;
      let line = `  ${st.id.slice(-4)} ${open ? '' : '[ยังไม่เปิด] '}${st.type} · ICE ${st.ice}`;
      if (r) line += ` · RTT ${r.avg.toFixed(0)}/${r.p95.toFixed(0)} ms · หาย ${loss.toFixed(1)}%`;
      if (open && quiet > SILENCE_SHOW_MS) line += ` · เงียบ ${(quiet / 1000).toFixed(0)} วิ`;
      lines.push(line);
    }
    return lines;
  }

  private summarize(arr: number[]): { avg: number; p95: number } | null {
    if (arr.length === 0) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    return { avg, p95 };
  }
}

export const net = new NetManager();