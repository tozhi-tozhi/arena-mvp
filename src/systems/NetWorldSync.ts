// src/systems/NetWorldSync.ts — ซิงก์เนื้อหาโลกที่ host คุม (ตอนนี้: ตัวแทะ) ให้เพื่อนเห็นตรงกัน
// host รันสมองเต็ม ส่งสถานะทุกตัว 20 ครั้งต่อวินาที · client รับแล้วป้อนเข้าตัวแทะแบบ "ตาม"
// รหัสของแต่ละตัว = ลำดับในรายการ (แมพมาจาก seed เดียวกัน ลำดับจึงตรงกันทุกเครื่อง)
// ส่งครบทุกแพ็กเก็ต ไม่พึ่งแพ็กเก็ตก่อนหน้า (เน็ต reliable:false) — ตายและวงเตือนอยู่ในสแนปช็อตทุกครั้ง
// ฮิต (client → host) และดาเมจ (host → เจ้าของ) แนบซ้ำสั้น ๆ แล้วตัดซ้ำด้วยเลขเหตุการณ์
// ทำงานเองได้: ผูกกับฉากเอง ดักข้อความเอง ไม่ต้องมีใครเรียก update
import Phaser from 'phaser';
import { GAME_WIDTH, GAME_HEIGHT, DEPTH } from '../config';
import { net } from './NetManager';
import type { SpawnedMinion } from './AreaMinions';

const SEND_EVERY_MS = 50;
const LABEL_EVERY_MS = 250;
const HIT_KEEP_MS = 600; // แนบฮิตซ้ำกี่ ms (กันแพ็กเก็ตหาย)
const SEEN_KEEP_MS = 5000; // จำเลขเหตุการณ์ที่เห็นแล้วกี่ ms
const DMG_MAX = 2000;

interface MyHit {
  hid: number;
  i: number;
  d: number;
  at: number;
}

export class NetWorldSync {
  private scene: Phaser.Scene;
  private getMinions: () => SpawnedMinion[];
  private lastSendAt: number = -1;
  /** host: เลขลำดับแพ็กเก็ตที่ส่ง · client: เลขล่าสุดที่รับ */
  private seq: number = 0;
  private lastQ: number = -1;
  private pending: any[] | null = null;
  private warned: boolean = false;
  private gone: boolean = false;
  private sent: number = 0;
  private got: number = 0;
  private used: number = 0;
  private stale: number = 0;
  private mismatch: number = 0;
  private err: number = 0;
  private hostN: number = -1;
  private label: Phaser.GameObjects.Text;
  private labelAt: number = 0;
  private prevHandler: ((fromId: string, m: any) => void) | null;
  private handler: (fromId: string, m: any) => void;

  // ---------- ฮิต / ดาเมจ ----------
  /** client: ตัวรับดาเมจที่ host ส่งมา (ฉากตั้งให้เรียก actor.takeDamage) */
  onDamage: ((amount: number, fx: number, fy: number) => void) | null = null;
  private hooked: boolean = false;
  private myHits: MyHit[] = [];
  private hitBase: number = Math.floor(Math.random() * 1000000000);
  private hitSeq: number = 0;
  private lastHitSendAt: number = -1;
  private dmgSeq: number = Math.floor(Math.random() * 1000000000);
  private seen = new Map<string, number>();
  private seenPruneAt: number = 0;
  private hitsSent: number = 0;
  private hitsGot: number = 0;
  private dmgSent: number = 0;
  private dmgGot: number = 0;

  constructor(scene: Phaser.Scene, getMinions: () => SpawnedMinion[]) {
    this.scene = scene;
    this.getMinions = getMinions;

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
      if (this.prevHandler) this.prevHandler(fromId, m);
    };
    net.onMessage = this.handler;

    scene.events.on(Phaser.Scenes.Events.UPDATE, this.tick, this);
    scene.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.destroy());
  }

  // ---------------------------------------------------------------
  // สถานะตัวแทะ (host → client)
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
    if (!net.role || net.status !== 'online') return;
    if (net.role === 'host') {
      this.send(now);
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
    net.broadcast({ t: 'ents', q: ++this.seq, m });
    this.sent++;
  }

  private apply() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    const list = this.getMinions();
    this.hostN = p.length;
    if (p.length !== list.length) {
      this.mismatch++;
      if (!this.warned) {
        this.warned = true;
        console.warn(`[sync] จำนวนตัวแทะไม่ตรงกัน host ${p.length} · เรา ${list.length}`);
      }
    }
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
        this.err++;
        if (this.err === 1) console.warn('[sync] ใช้ข้อมูลตัวแทะไม่สำเร็จ', err);
      }
    }
    this.used++;
  }

  /** host ว่าตัวนี้ตายแล้ว — ลบเงียบ ๆ ไม่ดรอปของ (ของดรอปซิงก์ตอน E5) */
  private vanish(s: SpawnedMinion) {
    try { s.collider?.destroy(); } catch { /* กันทำลายซ้ำ */ }
    s.collider = undefined;
    s.minion.destroy();
  }

  // ---------------------------------------------------------------
  // ฮิต: client ตีตัวแทะ → host ลดเลือดจริง
  // ---------------------------------------------------------------
  private bindHits() {
    const list = this.getMinions();
    if (list.length === 0) return;
    this.hooked = true;
    list.forEach((s, i) => {
      s.minion.onNetHit = (d: number) => this.recordHit(i, d);
    });
  }

  private recordHit(i: number, d: number) {
    this.myHits.push({ hid: this.hitBase + ++this.hitSeq, i, d, at: this.scene.time.now });
    this.hitsSent++;
  }

  /** client: แนบฮิตซ้ำช่วงสั้น ๆ ส่งให้ host (ตัดซ้ำที่ host ด้วยเลขฮิต) */
  private sendHits(now: number) {
    this.myHits = this.myHits.filter((h) => now - h.at <= HIT_KEEP_MS);
    if (this.myHits.length === 0) return;
    if (this.lastHitSendAt >= 0 && now - this.lastHitSendAt < SEND_EVERY_MS) return;
    this.lastHitSendAt = now;
    net.sendHost({ t: 'mh', h: this.myHits.map((h) => ({ k: h.hid, i: h.i, d: h.d })) });
  }

  /** host: รับฮิตของเพื่อน แล้วใช้ takeHit ของจริง (ลดเลือด/ตาย/ดรอป ทำที่ host) */
  private onHits(from: string, m: any) {
    if (net.role !== 'host' || !Array.isArray(m.h)) return;
    const now = this.scene.time.now;
    const list = this.getMinions();
    for (const h of m.h) {
      if (!h || !Number.isFinite(h.k) || !Number.isFinite(h.i) || !Number.isFinite(h.d)) continue;
      const key = `${from}:h${h.k}`;
      if (this.seen.has(key)) continue;
      this.seen.set(key, now);
      const s = list[Math.round(h.i)];
      if (!s || !s.minion.isAlive) continue;
      const dmg = Math.max(1, Math.min(DMG_MAX, Math.round(h.d)));
      this.hitsGot++;
      try {
        s.minion.takeHit(dmg);
      } catch (err) {
        this.err++;
        if (this.err === 1) console.warn('[sync] ใช้ฮิตของเพื่อนไม่สำเร็จ', err);
      }
    }
  }

  // ---------------------------------------------------------------
  // ดาเมจ: host ตัดสินว่าตัวแทะตีเพื่อนโดน → ส่งให้เครื่องเจ้าของรับเอง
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
    if (!net.role || net.status !== 'online') {
      this.label.setText('ซิงก์: ไม่ได้ออนไลน์');
    } else if (net.role === 'host') {
      this.label.setText(`ซิงก์ host · ส่ง ${this.sent} · ตัวแทะ ${n} · ฮิตรับ ${this.hitsGot} · ดาเมจส่ง ${this.dmgSent} · พลาด ${this.err}`);
    } else {
      this.label.setText(
        `ซิงก์ client · รับ ${this.got} · ไม่ตรง ${this.mismatch} · ฮิตส่ง ${this.hitsSent} · ดาเมจรับ ${this.dmgGot} · พลาด ${this.err} · host ${this.hostN}/เรา ${n}`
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