// src/systems/NetWorldSync.ts — ซิงก์เนื้อหาโลกที่ host คุม (ตัวแทะ + บอส) ให้เพื่อนเห็นตรงกัน
// host รันสมองเต็ม ส่งสถานะทุกตัว 20 ครั้งต่อวินาที · client รับแล้วป้อนเข้าตัวที่ "ตาม"
// รหัสของแต่ละตัว = ลำดับในรายการ (แมพมาจาก seed เดียวกัน ลำดับจึงตรงกันทุกเครื่อง)
// ส่งครบทุกแพ็กเก็ต ไม่พึ่งแพ็กเก็ตก่อนหน้า (เน็ต reliable:false) — ตายและวงเตือนอยู่ในสแนปช็อตทุกครั้ง
// ฮิต (client → host) และดาเมจ (host → เจ้าของ) แนบซ้ำสั้น ๆ แล้วตัดซ้ำด้วยเลขเหตุการณ์
// ไฟไหม้ (host → เจ้าของ) รวมเป็นก้อนทุก 100 ms
// ทำงานเองได้: ผูกกับฉากเอง ดักข้อความเอง ไม่ต้องมีใครเรียก update
import Phaser from 'phaser';
import { GAME_WIDTH, GAME_HEIGHT, DEPTH } from '../config';
import { net } from './NetManager';
import type { SpawnedMinion } from './AreaMinions';
import type { SpawnedBoss } from './AreaBosses';

const SEND_EVERY_MS = 50;
const LABEL_EVERY_MS = 250;
const BURN_EVERY_MS = 100;
const HIT_KEEP_MS = 600; // แนบฮิตซ้ำกี่ ms (กันแพ็กเก็ตหาย)
const SEEN_KEEP_MS = 5000; // จำเลขเหตุการณ์ที่เห็นแล้วกี่ ms
const DMG_MAX = 2000;
const BURN_MAX = 500;
const HOST_LOST_MS = 2000; // host หลุดเกินนี้ = เครื่องเรารับช่วงคิดเอง
interface MyHit {
  hid: number;
  i: number;
  d: number;
  /** 0 ตัวแทะ · 1 บอส · 2 ร่างปลอมของบอส (d = ลำดับร่าง) */
  kind: number;
  at: number;
}

export class NetWorldSync {
  private scene: Phaser.Scene;
  private getMinions: () => SpawnedMinion[];
  private getBosses: () => SpawnedBoss[];
  private lastSendAt: number = -1;
  /** host: เลขลำดับแพ็กเก็ตที่ส่ง · client: เลขล่าสุดที่รับ */
  private seq: number = 0;
  private lastQ: number = -1;
  private pending: any[] | null = null;
  private pendingB: any[] | null = null;
  private warned: boolean = false;
  private gone: boolean = false;
  private sent: number = 0;
  private got: number = 0;
  private stale: number = 0;
  private mismatch: number = 0;
  private err: number = 0;
  private hostN: number = -1;
  private hostB: number = -1;
  private label: Phaser.GameObjects.Text;
  private labelAt: number = 0;
  private prevHandler: ((fromId: string, m: any) => void) | null;
  private handler: (fromId: string, m: any) => void;

  // ---------- ฮิต / ดาเมจ / ไฟไหม้ ----------
  /** client: ตัวรับดาเมจที่ host ส่งมา (ฉากตั้งให้เรียก actor.takeDamage) */
  onDamage: ((amount: number, fx: number, fy: number) => void) | null = null;
  /** client: ตัวรับไฟไหม้ที่ host ส่งมา (ฉากตั้งให้เรียก actor.applyBurn) */
  onBurn: ((deltaMs: number) => void) | null = null;
  /** client: host ประกาศจบทริป (ล้มครบทุกคน) */
  onOver: (() => void) | null = null;
  /** เราที่ล้มอยู่ถูกเพื่อนฟื้น */
  onRevive: (() => void) | null = null;
  private overSent: boolean = false;
  // ---------- ลูท: host ตัดสินว่าใครเก็บของชิ้นนั้นได้ก่อน ----------
  /** host: ฉากตั้งให้สร้างรายการของที่ตกใหม่ + เลขของพื้นแมพที่ถูกเก็บแล้ว */
  itemSnap: (() => { d: any[]; gc: number[] }) | null = null;
  /** host: เพื่อนขอเก็บของ (ฉากตัดสินใครมาก่อน) */
  onPickReq: ((from: string, id: number) => void) | null = null;
  /** client: host ประกาศว่าของ id ถูก by เก็บไปแล้ว */
  onGone: ((id: number, by: string) => void) | null = null;
  /** client: รายการของที่ host ส่งมา */
  onItemList: ((d: any[], gc: number[]) => void) | null = null;
  private itemSeq: number = 0;
  private lastItemQ: number = -1;
  private lastItemAt: number = 0;
  /** client: host หลุดแล้วเรารับช่วงคิดเอง (ฉากตั้งให้ปลดกติกาออนไลน์) */
  onTakeOver: (() => void) | null = null;
  private lostAt: number = -1;
  private tookOver: boolean = false;
  private hooked: boolean = false;
  private myHits: MyHit[] = [];
  private hitBase: number = Math.floor(Math.random() * 1000000000);
  private hitSeq: number = 0;
  private lastHitSendAt: number = -1;
  private dmgSeq: number = Math.floor(Math.random() * 1000000000);
  private seen = new Map<string, number>();
  private seenPruneAt: number = 0;
  private burnAcc = new Map<string, number>();
  private lastBurnAt: number = 0;
  private hitsSent: number = 0;
  private hitsGot: number = 0;
  private dmgSent: number = 0;
  private dmgGot: number = 0;

  constructor(scene: Phaser.Scene, getMinions: () => SpawnedMinion[], getBosses: () => SpawnedBoss[]) {
    this.scene = scene;
    this.getMinions = getMinions;
    this.getBosses = getBosses;

    this.label = scene.add
      .text(GAME_WIDTH - 12, GAME_HEIGHT - 30, '', {
        fontFamily: 'monospace',
        fontSize: '11px',
        color: '#9de7ff',
        stroke: '#000000',
        strokeThickness: 3
      })
      .setOrigin(1, 1)
      .setDepth(DEPTH.HUD)
      .setScrollFactor(0);

    // ดักข้อความของเราเอง แล้วส่งข้อความอื่นต่อให้ตัวเดิม (NetGhosts)
    this.prevHandler = net.onMessage;
    this.handler = (fromId: string, m: any) => {
      if (m && m.t === 'ents') {
        this.onEnts(m);
        return;
      }
      if (m && m.t === 'mh') {
        this.onHits(fromId, m);
        return;
      }
      if (m && m.t === 'dmg') {
        this.onDmg(fromId, m);
        return;
      }
      if (m && m.t === 'bn') {
        this.onBurnMsg(m);
        return;
      }
      if (m && m.t === 'over') {
        if (net.role === 'client' && this.onOver) this.onOver();
        return;
      }
      if (m && m.t === 'rq') {
        this.onReviveReq(m);
        return;
      }
      if (m && m.t === 'rv') {
        this.onReviveMsg(fromId, m);
        return;
      }
      if (m && m.t === 'pk') {
        this.onPickMsg(fromId, m);
        return;
      }
      if (m && m.t === 'gone') {
        this.onGoneMsg(fromId, m);
        return;
      }
      if (m && m.t === 'it') {
        this.onItemsMsg(m);
        return;
      }
      if (this.prevHandler) this.prevHandler(fromId, m);
    };
    net.onMessage = this.handler;

    scene.events.on(Phaser.Scenes.Events.UPDATE, this.tick, this);
    scene.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.destroy());
  }

  // ---------------------------------------------------------------
  // สถานะตัวแทะ + บอส (host → client)
  // ---------------------------------------------------------------
  /** client: รับข้อความ ents จาก host (ตัดแพ็กเก็ตเก่าด้วยเลขลำดับ q) */
  onEnts(m: any) {
    this.got++;
    if (net.role !== 'client' || !m || typeof m.q !== 'number') return;
    if (m.q <= this.lastQ) {
      this.stale++;
      return;
    }
    this.lastQ = m.q;
    if (Array.isArray(m.m)) this.pending = m.m;
    if (Array.isArray(m.b)) this.pendingB = m.b;
  }

  private tick() {
    if (this.gone) return;
    this.update(this.scene.time.now);
  }

  /** เรียกซ้ำได้ ไม่เสียหาย (ฉากเดิมอาจยังเรียกอยู่) */
  update(now: number) {
    if (this.gone) return;
    this.refreshLabel(now);
    this.pruneSeen(now);
    this.watchHost(now);
    if (!net.role || net.status !== 'online') return;
    if (net.role === 'host') {
      this.send(now);
      this.flushBurn(now);
      this.sendItems(now);
    } else {
      if (!this.hooked) this.bindHits();
      this.apply();
      this.sendHits(now);
    }
  }

  private send(now: number) {
    if (this.lastSendAt >= 0 && now - this.lastSendAt < SEND_EVERY_MS) return;
    this.lastSendAt = now;
    if (net.openPeerIds().length === 0) return;
    const m = this.getMinions().map((s) => {
      try {
        return s.minion.isAlive ? s.minion.getNet() : { d: 1 };
      } catch (_e) {
        this.err++;
        return { d: 1 };
      }
    });
    const b = this.getBosses().map((s) => {
      try {
        return s.boss.isAlive ? s.boss.getNet() : { d: 1 };
      } catch (_e) {
        this.err++;
        return { d: 1 };
      }
    });
    net.broadcast({ t: 'ents', q: ++this.seq, m, b });
    this.sent++;
  }

  private apply() {
    const p = this.pending;
    const pb = this.pendingB;
    this.pending = null;
    this.pendingB = null;

    if (p) {
      const list = this.getMinions();
      this.hostN = p.length;
      if (p.length !== list.length) this.noteMismatch(`ตัวแทะ host ${p.length} · เรา ${list.length}`);
      // ใช้เท่าที่มีทั้งสองฝั่ง ไม่ทิ้งทั้งแพ็กเก็ต · ตัวหนึ่งพังไม่ฉุดตัวอื่น
      const n = Math.min(p.length, list.length);
      for (let i = 0; i < n; i++) {
        const e = p[i];
        const s = list[i];
        if (!e || !s || !s.minion.isAlive) continue;
        try {
          if (e.d === 1) this.vanish(s);
          else s.minion.applyNet(e);
        } catch (err) {
          this.fail(err);
        }
      }
    }

    if (pb) {
      const list = this.getBosses();
      this.hostB = pb.length;
      if (pb.length !== list.length) this.noteMismatch(`บอส host ${pb.length} · เรา ${list.length}`);
      const n = Math.min(pb.length, list.length);
      for (let i = 0; i < n; i++) {
        const e = pb[i];
        const s = list[i];
        if (!e || !s || !s.boss.isAlive) continue;
        try {
          if (e.d === 1) this.vanishBoss(s);
          else s.boss.applyNet(e);
        } catch (err) {
          this.fail(err);
        }
      }
    }
  }

  private noteMismatch(text: string) {
    this.mismatch++;
    if (!this.warned) {
      this.warned = true;
      console.warn(`[sync] จำนวนไม่ตรงกัน ${text}`);
    }
  }

  private fail(err: any) {
    this.err++;
    if (this.err === 1) console.warn('[sync] ใช้ข้อมูลไม่สำเร็จ', err);
  }

  /** host ว่าตัวนี้ตายแล้ว — ลบเงียบ ๆ ไม่ดรอปของ (ของดรอปซิงก์ตอน E5) */
  private vanish(s: SpawnedMinion) {
    try { s.collider?.destroy(); } catch { /* กันทำลายซ้ำ */ }
    s.collider = undefined;
    s.minion.destroy();
  }

  private vanishBoss(s: SpawnedBoss) {
    try { s.collider?.destroy(); } catch { /* กันทำลายซ้ำ */ }
    s.collider = undefined;
    s.boss.netDie();
  }

  // ---------------------------------------------------------------
  // ฮิต: client ตีตัวแทะ/บอส → host ลดเลือดจริง
  // ---------------------------------------------------------------
  private bindHits() {
    const ms = this.getMinions();
    const bs = this.getBosses();
    if (ms.length === 0 && bs.length === 0) return;
    this.hooked = true;
    ms.forEach((s, i) => {
      s.minion.onNetHit = (d: number) => this.recordHit(i, d, 0);
    });
    bs.forEach((s, i) => {
      s.boss.onNetHit = (d: number) => this.recordHit(i, d, 1);
      s.boss.onNetDecoy = (k: number) => this.recordHit(i, k, 2);
    });
  }

  private recordHit(i: number, d: number, kind: number) {
    this.myHits.push({ hid: this.hitBase + ++this.hitSeq, i, d, kind, at: this.scene.time.now });
    this.hitsSent++;
  }

  /** client: แนบฮิตซ้ำช่วงสั้น ๆ ส่งให้ host (ตัดซ้ำที่ host ด้วยเลขฮิต) */
  private sendHits(now: number) {
    this.myHits = this.myHits.filter((h) => now - h.at <= HIT_KEEP_MS);
    if (this.myHits.length === 0) return;
    if (this.lastHitSendAt >= 0 && now - this.lastHitSendAt < SEND_EVERY_MS) return;
    this.lastHitSendAt = now;
    net.sendHost({ t: 'mh', h: this.myHits.map((h) => ({ k: h.hid, i: h.i, d: h.d, b: h.kind })) });
  }

  /** host: รับฮิตของเพื่อน แล้วใช้ takeHit/takeDamage ของจริง (ลดเลือด/ตาย/ดรอป ทำที่ host) */
  private onHits(from: string, m: any) {
    if (net.role !== 'host' || !Array.isArray(m.h)) return;
    const now = this.scene.time.now;
    const minions = this.getMinions();
    const bosses = this.getBosses();
    for (const h of m.h) {
      if (!h || !Number.isFinite(h.k) || !Number.isFinite(h.i) || !Number.isFinite(h.d)) continue;
      const key = `${from}:h${h.k}`;
      if (this.seen.has(key)) continue;
      this.seen.set(key, now);
      const idx = Math.round(h.i);
      const dmg = Math.max(1, Math.min(DMG_MAX, Math.round(h.d)));
      try {
        if (h.b === 2) {
          // เพื่อนตีร่างปลอมของมายา: host แตกร่างจริง (สามเหลี่ยมลงโทษวางที่ host ตามกติกาเดิม)
          const s = bosses[idx];
          if (!s || !s.boss.isAlive) continue;
          this.hitsGot++;
          s.boss.hitDecoy(Math.round(h.d));
        } else if (h.b === 1) {
          const s = bosses[idx];
          if (!s || !s.boss.isAlive) continue;
          this.hitsGot++;
          s.boss.takeDamage(dmg);
        } else {
          const s = minions[idx];
          if (!s || !s.minion.isAlive) continue;
          this.hitsGot++;
          s.minion.takeHit(dmg);
        }
      } catch (err) {
        this.fail(err);
      }
    }
  }

  // ---------------------------------------------------------------
  // ดาเมจ + ไฟไหม้: host ตัดสินว่าเพื่อนโดน → ส่งให้เครื่องเจ้าของรับเอง
  // ---------------------------------------------------------------
  /** host เรียก: ส่งดาเมจให้เพื่อนคนนั้น (แนบซ้ำ 3 ครั้ง ตัดซ้ำที่ปลายทางด้วยเลข) */
  sendDamage(id: string, amount: number, fx: number, fy: number) {
    if (this.gone) return;
    const msg = { t: 'dmg', id: ++this.dmgSeq, a: Math.round(amount), x: Math.round(fx), y: Math.round(fy) };
    net.sendTo(id, msg);
    this.dmgSent++;
    this.scene.time.delayedCall(70, () => {
      if (!this.gone) net.sendTo(id, msg);
    });
    this.scene.time.delayedCall(160, () => {
      if (!this.gone) net.sendTo(id, msg);
    });
  }

  /** host เรียกทุกเฟรมที่เพื่อนอยู่ในไฟ — สะสมแล้วส่งเป็นก้อนทุก 100 ms */
  sendBurn(id: string, deltaMs: number) {
    if (this.gone) return;
    this.burnAcc.set(id, (this.burnAcc.get(id) ?? 0) + deltaMs);
  }

  private flushBurn(now: number) {
    if (now - this.lastBurnAt < BURN_EVERY_MS) return;
    this.lastBurnAt = now;
    for (const [id, ms] of this.burnAcc) {
      if (ms > 0) net.sendTo(id, { t: 'bn', d: Math.round(ms) });
    }
    this.burnAcc.clear();
  }

  /** client: รับดาเมจจาก host */
  private onDmg(from: string, m: any) {
    if (net.role !== 'client' || !Number.isFinite(m.id) || !Number.isFinite(m.a)) return;
    const key = `${from}:d${m.id}`;
    if (this.seen.has(key)) return;
    this.seen.set(key, this.scene.time.now);
    this.dmgGot++;
    const amount = Math.max(1, Math.min(DMG_MAX, Math.round(m.a)));
    const fx = Number.isFinite(m.x) ? m.x : 0;
    const fy = Number.isFinite(m.y) ? m.y : 0;
    if (this.onDamage) this.onDamage(amount, fx, fy);
  }

  /** client: รับไฟไหม้จาก host */
  private onBurnMsg(m: any) {
    if (net.role !== 'client' || !Number.isFinite(m.d)) return;
    const d = Math.max(1, Math.min(BURN_MAX, Math.round(m.d)));
    if (this.onBurn) this.onBurn(d);
  }
  // ---------------------------------------------------------------
  // จบทริปเมื่อล้มครบ (host ตัดสิน) + ฟื้นเพื่อน
  // ---------------------------------------------------------------
  /** host: ล้มครบทุกคนแล้ว ประกาศให้ทุกคนจบทริป (แนบซ้ำเผื่อแพ็กเก็ตหาย) */
  sendOver() {
    if (this.gone || net.role !== 'host' || this.overSent) return;
    this.overSent = true;
    const msg = { t: 'over' };
    net.broadcast(msg);
    for (const ms of [120, 350, 800]) {
      this.scene.time.delayedCall(ms, () => {
        if (!this.gone) net.broadcast(msg);
      });
    }
  }

  /** ฟื้นเพื่อนที่ล้ม (targetId = peer id ของเขา) — host ส่งตรง · client ฝากผ่าน host · แนบซ้ำ 3 ครั้ง */
  sendRevive(targetId: string) {
    if (this.gone) return;
    const isHost = net.role === 'host';
    const msg = { t: isHost ? 'rv' : 'rq', id: ++this.dmgSeq, to: targetId };
    const go = () => {
      if (this.gone) return;
      if (isHost) net.sendTo(targetId, msg);
      else net.sendHost(msg);
    };
    go();
    this.scene.time.delayedCall(70, go);
    this.scene.time.delayedCall(160, go);
  }

  /** host: client ขอฟื้นใคร — ถ้าเป็นตัว host เองฟื้นตรง ๆ ไม่งั้นส่งต่อให้เจ้าของ */
  private onReviveReq(m: any) {
    if (net.role !== 'host' || !Number.isFinite(m.id) || typeof m.to !== 'string') return;
    if (m.to === net.myId) {
      this.applyRevive(`req:${m.id}`);
      return;
    }
    net.sendTo(m.to, { t: 'rv', id: m.id, to: m.to });
  }

  /** ผู้เล่นที่ล้ม: รับคำสั่งฟื้น */
  private onReviveMsg(from: string, m: any) {
    if (net.role !== 'client' || !Number.isFinite(m.id)) return;
    this.applyRevive(`${from}:r${m.id}`);
  }

  private applyRevive(key: string) {
    if (this.seen.has(key)) return;
    this.seen.set(key, this.scene.time.now);
    if (this.onRevive) this.onRevive();
  }

  /** client: ติดตามว่า host ยังอยู่ไหม — หลุดเกิน 2 วินาที = เรารับช่วงคิดเอง */
  private watchHost(now: number) {
    if (net.role !== 'client' || this.tookOver) return;
    if (net.status === 'online') {
      this.lostAt = -1;
      return;
    }
    if (net.status !== 'failed') return;
    if (this.lostAt < 0) this.lostAt = now;
    if (now - this.lostAt < HOST_LOST_MS) return;
    this.tookOver = true;
    this.takeOver();
  }

  /** ตัวแทะและบอสที่เคย "ตาม" host เปลี่ยนเป็นตัวที่คิดเอง */
  private takeOver() {
    for (const s of this.getMinions()) {
      try {
        if (s.minion.isAlive) s.minion.takeOver();
      } catch (err) {
        this.fail(err);
      }
    }
    for (const s of this.getBosses()) {
      try {
        if (s.boss.isAlive) s.boss.takeOver();
      } catch (err) {
        this.fail(err);
      }
    }
    this.myHits = [];
    if (this.onTakeOver) this.onTakeOver();
  }

  // ---------------------------------------------------------------
  // ลูท
  // ---------------------------------------------------------------
  /** host: ส่งรายการของที่ตกใหม่ + ของพื้นแมพที่ถูกเก็บแล้ว ทุก 250 ms (ส่งครบทุกครั้ง กันแพ็กเก็ตหาย) */
  private sendItems(now: number) {
    if (!this.itemSnap || now - this.lastItemAt < 250) return;
    this.lastItemAt = now;
    if (net.openPeerIds().length === 0) return;
    const s = this.itemSnap();
    net.broadcast({ t: 'it', q: ++this.itemSeq, d: s.d, gc: s.gc });
  }

  /** client: ขอเก็บของ id (แนบซ้ำ 3 ครั้ง ตัดซ้ำที่ host) */
  sendPick(id: number) {
    if (this.gone || net.role !== 'client') return;
    const msg = { t: 'pk', id };
    net.sendHost(msg);
    this.scene.time.delayedCall(70, () => {
      if (!this.gone) net.sendHost(msg);
    });
    this.scene.time.delayedCall(160, () => {
      if (!this.gone) net.sendHost(msg);
    });
  }

  /** host: ประกาศว่าของ id ถูก by เก็บไปแล้ว (แนบซ้ำ 3 ครั้ง ตัดซ้ำที่ปลายทาง) */
  sendGone(id: number, by: string) {
    if (this.gone || net.role !== 'host') return;
    const msg = { t: 'gone', id, by };
    net.broadcast(msg);
    this.scene.time.delayedCall(70, () => {
      if (!this.gone) net.broadcast(msg);
    });
    this.scene.time.delayedCall(160, () => {
      if (!this.gone) net.broadcast(msg);
    });
  }

  private onPickMsg(from: string, m: any) {
    if (net.role !== 'host' || !Number.isFinite(m.id)) return;
    const key = `${from}:p${m.id}`;
    if (this.seen.has(key)) return;
    this.seen.set(key, this.scene.time.now);
    if (this.onPickReq) this.onPickReq(from, Math.round(m.id));
  }

  private onGoneMsg(from: string, m: any) {
    if (net.role !== 'client' || !Number.isFinite(m.id) || typeof m.by !== 'string') return;
    const key = `${from}:g${m.id}`;
    if (this.seen.has(key)) return;
    this.seen.set(key, this.scene.time.now);
    if (this.onGone) this.onGone(Math.round(m.id), m.by);
  }

  private onItemsMsg(m: any) {
    if (net.role !== 'client' || !Number.isFinite(m.q) || m.q <= this.lastItemQ) return;
    this.lastItemQ = m.q;
    if (this.onItemList) this.onItemList(Array.isArray(m.d) ? m.d : [], Array.isArray(m.gc) ? m.gc : []);
  }
  private pruneSeen(now: number) {
    if (now - this.seenPruneAt < 1000) return;
    this.seenPruneAt = now;
    for (const [k, t] of this.seen) {
      if (now - t > SEEN_KEEP_MS) this.seen.delete(k);
    }
  }

  // ---------------------------------------------------------------
  /** ข้อความสถานะมุมขวาล่าง — ไว้ดูด้วยตาว่าซิงก์ทำงานไหม */
  private refreshLabel(now: number) {
    if (now - this.labelAt < LABEL_EVERY_MS) return;
    this.labelAt = now;
    if (!this.label.active) return;
    const n = this.getMinions().length;
    const nb = this.getBosses().length;
    if (!net.role || net.status !== 'online') {
      this.label.setText(this.tookOver ? 'ซิงก์: host หลุด · เล่นต่อคนเดียว' : 'ซิงก์: ไม่ได้ออนไลน์');
    } else if (net.role === 'host') {
      this.label.setText(
        `ซิงก์ host · ส่ง ${this.sent} · แทะ ${n} บอส ${nb} · ฮิตรับ ${this.hitsGot} · ดาเมจส่ง ${this.dmgSent} · พลาด ${this.err}`
      );
    } else {
      this.label.setText(
        `ซิงก์ client · รับ ${this.got} · ไม่ตรง ${this.mismatch} · ฮิตส่ง ${this.hitsSent} · ดาเมจรับ ${this.dmgGot} · พลาด ${this.err} · host ${this.hostN}/${this.hostB} เรา ${n}/${nb}`
      );
    }
  }

  destroy() {
    if (this.gone) return;
    this.gone = true;
    this.scene.events.off(Phaser.Scenes.Events.UPDATE, this.tick, this);
    if (net.onMessage === this.handler) net.onMessage = this.prevHandler;
    if (this.label.active) this.label.destroy();
  }
}