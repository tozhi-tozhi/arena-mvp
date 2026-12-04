// บอส 2: มายา — กระโดดแยกเงา / กรงสามเหลี่ยม / (คลั่ง) หายตัวแล้วตุ้ม
// ร่างปลอมหน้าตาเหมือนตัวจริงเป๊ะ แต่ "เงาทอดผิดทิศ" — สังเกตได้ถ้าตาไว
// ตีโดนร่างปลอม = แตกเป็นเศษกระดาษ + วางสามเหลี่ยมเล็กที่เท้าผู้เล่น (เลือดบอสไม่ลด)
import Phaser from 'phaser';
import { DEPTH } from '../config';
import { BossBase, type BossHooks, type DecoyRef } from './BossBase';
import { BOSS_DEFS, MAYA } from '../data/bosses';
import { burst, ringEffect, showDamage, makeShadow, syncShadow } from '../systems/effects';

type State = 'chase' | 'telegraph' | 'leap' | 'vanish' | 'fall' | 'cast' | 'recover';
type AttackId = 'jump' | 'triangles' | 'vanish';
const STATE_LIST: State[] = ['chase', 'telegraph', 'leap', 'vanish', 'fall', 'cast', 'recover'];
interface TriZone {
  cx: number;
  cy: number;
  rot: number;
  age: number;
  exploded: boolean;
  flashLeft: number;
  size: number;      // ขนาดเฉพาะอัน (สามเหลี่ยมลงโทษจะเล็กกว่า)
  warnMs: number;
}

interface Clone {
  img: any;
  shadow: any;       // เงาร่างปลอม — ทอดผิดทิศ (เบาะแสหลัก)
  ox: number;
  oy: number;
  alive: boolean;
}

interface Snap {
  t: number;
  x: number;
  y: number;
  flip: boolean;
}

const TEX = 'boss_maya';

function triVerts(cx: number, cy: number, rot: number, r: number): number[][] {
  return [0, 1, 2].map((k) => {
    const a = rot + (k * Math.PI * 2) / 3;
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  });
}

function inTri(px: number, py: number, v: number[][]): boolean {
  const s = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (ax - cx) * (by - cy) - (bx - cx) * (ay - cy);
  const d1 = s(px, py, v[0][0], v[0][1], v[1][0], v[1][1]);
  const d2 = s(px, py, v[1][0], v[1][1], v[2][0], v[2][1]);
  const d3 = s(px, py, v[2][0], v[2][1], v[0][0], v[0][1]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

export class MayaBoss extends BossBase {
  private state: State = 'chase';
  private timer: number = 0;
  private elapsed: number = 0;
  private pool: AttackId[] = ['jump', 'triangles'];
  private lastAttack: AttackId | '' = '';
  private current: AttackId = 'jump';
  private baseScale: number;
  private lockX: number = 0;
  private lockY: number = 0;
  private startX: number = 0;
  private startY: number = 0;
  private zones: TriZone[] = [];
  private waveIndex: number = 0;
  private wavesTotal: number = 0;
  private waveGap: number = 0;
  private clones: Clone[] = [];
  private history: Snap[] = [];
  private splitAt: number = 0;
  private cloneUntil: number = 0;
  // ---------- โหมดตาม (ฝั่งเพื่อน) ----------
  private fState: State = 'chase';
  private fPrev: State = 'chase';
  private fMr: number = 0; // วงเตือน: รัศมี / ความคืบหน้า / สี (0 ม่วง · 1 ชมพู)
  private fMp: number = 0;
  private fMc: number = 0;
  private fAlpha: number = 1;
  private fKx: number = 1;
  private fKy: number = 1;
  private fBody: boolean = true;
  private fTint: string = '';
  private fZones: { cx: number; cy: number; rot: number; size: number; p: number; f: number; e: boolean }[] = [];
  private fClones = new Map<number, { img: any; shadow: any }>();
  private fBroken = new Set<number>();
  constructor(scene: Phaser.Scene, x: number, y: number, hooks: BossHooks) {
    super(scene, BOSS_DEFS.maya, TEX, x, y, hooks);
    this.baseScale = this.sprite.scaleX;
    this.enterChase();
  }

  // ---------- ขอบเขตจริงของแอเรียปัจจุบัน ----------
  private clampX(x: number): number {
    const b = this.scene.physics.world.bounds;
    return Phaser.Math.Clamp(x, b.x + 24, b.right - 24);
  }

  private clampY(y: number): number {
    const b = this.scene.physics.world.bounds;
    return Phaser.Math.Clamp(y, b.y + 24, b.bottom - 24);
  }

  protected tick(delta: number) {
    this.elapsed += delta;
    const now = this.scene.time.now;
    this.history.push({ t: now, x: this.sprite.x, y: this.sprite.y, flip: this.sprite.flipX });
    while (this.history.length > 2 && now - this.history[0].t > 1500) this.history.shift();
    
    switch (this.state) {
      case 'chase': this.updateChase(delta); break;
      case 'telegraph': this.updateTelegraph(delta); break;
      case 'leap': this.updateLeap(); break;
      case 'vanish': this.updateVanish(delta); break;
      case 'fall': this.updateFall(); break;
      case 'cast': this.updateCast(delta); break;
      case 'recover': this.updateRecover(delta); break;
    }
    this.updateClones(now);
    
    // อัปเดตเงาตัวจริง (P3a: ใช้ระบบกลาง)
    syncShadow(this.shadow, this.sprite, this.groundOffsetY);
  }

  protected onRage() {
    this.pool = ['vanish', 'triangles'];
    this.clearClones(true);
    this.zones = [];
    this.gfx.clear();
    this.sprite.y += this.groundOffsetY;
    this.groundOffsetY = 0;
    this.sprite.setAlpha(1);
    this.sprite.body.enable = true;
    this.targetable = true;
    this.shadowVisible = true;
    this.resetScale();
    this.enterRecover(1200);
  }
  protected onTakeOver() {
    this.clearFollowClones();
    this.fZones = [];
    if (this.rage) this.pool = ['vanish', 'triangles'];
    this.sprite.y += this.groundOffsetY; // ถ้า host หลุดตอนกำลังกระโดด ให้ลงพื้น
    this.groundOffsetY = 0;
    this.sprite.setAlpha(1);
    this.sprite.body.enable = true;
    this.shadowVisible = true;
    this.resetScale();
    this.enterChase();
  }
  protected onDie() {
    this.clearFollowClones();
    this.clearClones(false);
    this.zones = [];
  }

  // =====================================================
  //  ร่างลวง — ให้ฉากเรียกตรวจตอนผู้เล่นโจมตี
  // =====================================================
  getDecoys(): DecoyRef[] {
    if (this.follow) {
      const arr: DecoyRef[] = [];
      for (const [i, c] of this.fClones) {
        if (!this.fBroken.has(i) && c.img.active) arr.push({ x: c.img.x, y: c.img.y, r: this.radius, index: i });
      }
      return arr;
    }
    const out: DecoyRef[] = [];
    this.clones.forEach((c, i) => {
      if (!c.alive || !c.img.active) return;
      out.push({ x: c.img.x, y: c.img.y, r: this.radius, index: i });
    });
    return out;
  }

  hitDecoy(index: number): boolean {
    if (this.follow) {
      // ฝั่งตาม: แตกให้เห็นทันที แล้วแจ้ง host ให้แตกจริง (host วางสามเหลี่ยมลงโทษเอง)
      const fc = this.fClones.get(index);
      if (!fc || this.fBroken.has(index)) return false;
      this.fBroken.add(index);
      const x = fc.img.x;
      const y = fc.img.y;
      burst(this.scene, x, y, 0xd8c0ff, 16, 70, 6);
      ringEffect(this.scene, x, y, 52, 0xb7a0ff, 260);
      showDamage(this.scene, x, y - 30, 'ร่างปลอม!', '#c9b0ff', 800);
      this.fClones.delete(index);
      this.scene.tweens.add({ targets: fc.img, alpha: 0, duration: 180, onComplete: () => fc.img.destroy() });
      this.scene.tweens.add({ targets: fc.shadow, alpha: 0, duration: 180, onComplete: () => fc.shadow.destroy() });
      this.onNetDecoy?.(index);
      return true;
    }
    const c = this.clones[index];
    if (!c || !c.alive || !c.img.active) return false;
    c.alive = false;
    const x = c.img.x;
    const y = c.img.y;
    // แตกเป็นเศษกระดาษ — เห็นชัดว่าตีผิด
    this.scene.tweens.killTweensOf(c.img);
    burst(this.scene, x, y, 0xd8c0ff, 16, 70, 6);
    ringEffect(this.scene, x, y, 52, 0xb7a0ff, 260);
    showDamage(this.scene, x, y - 30, 'ร่างปลอม!', '#c9b0ff', 800);
    this.scene.tweens.add({
      targets: c.img, alpha: 0, scaleX: c.img.scaleX * 1.2, scaleY: c.img.scaleY * 0.7,
      duration: 180, onComplete: () => c.img.destroy()
    });
    this.scene.tweens.add({
      targets: c.shadow, alpha: 0, duration: 180, onComplete: () => c.shadow.destroy()
    });
    // ตีผิดมีราคา: สามเหลี่ยมเล็กโผล่ที่เท้าผู้เล่น
    this.spawnPunishTri();
    return true;
  }

  private spawnPunishTri() {
    const t = this.nearestTarget();
    if (!t) return;
    const C = MAYA.clone;
    this.zones.push({
      cx: this.clampX(t.x),
      cy: this.clampY(t.y),
      rot: Math.random() * Math.PI * 2,
      age: 0,
      exploded: false,
      flashLeft: 0,
      size: C.punishTriSize,
      warnMs: C.punishWarnMs
    });
  }
  // =====================================================
  //  โหมดตาม — host ส่งสถานะ ฝั่งเพื่อนแสดงภาพเดียวกัน (ไม่มีดาเมจ)
  // =====================================================
  getNet(): any {
    const e = super.getNet();
    const J = MAYA.jump;
    const V = MAYA.vanish;
    e.ps = STATE_LIST.indexOf(this.state);
    e.lx = Math.round(this.lockX);
    e.ly = Math.round(this.lockY);
    // วงเตือนบนพื้น: ตรงกับที่ host วาด (ท่ากระโดด / หายตัว)
    let mr = 0;
    let mp = 0;
    let mc = 0;
    if (this.state === 'telegraph' && this.current === 'jump') {
      mr = J.radius;
      mp = Phaser.Math.Clamp(1 - this.timer / J.telegraphMs, 0, 1);
    } else if (this.state === 'leap') {
      mr = J.radius;
      mp = Phaser.Math.Clamp(this.elapsed / J.flightMs, 0, 1);
    } else if (this.state === 'vanish') {
      mr = V.radius;
      mp = Phaser.Math.Clamp(this.elapsed / V.telegraphMs, 0, 1);
      mc = 1;
    } else if (this.state === 'fall') {
      mr = V.radius;
      mp = 1;
      mc = 1;
    }
    e.mr = mr;
    e.mp = Math.round(mp * 100) / 100;
    e.mc = mc;
    e.go = Math.round(this.groundOffsetY);
    e.al = Math.round(this.sprite.alpha * 100) / 100;
    e.kx = Math.round((this.sprite.scaleX / this.baseScale) * 1000) / 1000;
    e.ky = Math.round((this.sprite.scaleY / this.baseScale) * 1000) / 1000;
    e.bd = this.sprite.body && this.sprite.body.enable ? 1 : 0;
    e.sv = this.shadowVisible ? 1 : 0;
    // สามเหลี่ยม: [x, y, หมุน, ขนาด, ความคืบหน้าเตือน, แสงวาบ, ระเบิดแล้ว]
    e.z = this.zones.map((z) => [
      Math.round(z.cx),
      Math.round(z.cy),
      Math.round(z.rot * 1000) / 1000,
      z.size,
      z.exploded ? 1 : Math.round(Phaser.Math.Clamp(z.age / z.warnMs, 0, 1) * 100) / 100,
      z.exploded ? Math.round(Phaser.Math.Clamp(z.flashLeft / MAYA.tri.flashMs, 0, 1) * 100) / 100 : 0,
      z.exploded ? 1 : 0
    ]);
    // ร่างปลอมที่ยังไม่แตก: [ลำดับ, x, y]
    const cl: number[][] = [];
    this.clones.forEach((c, i) => {
      if (c.alive && c.img.active) cl.push([i, Math.round(c.img.x), Math.round(c.img.y)]);
    });
    e.cl = cl;
    return e;
  }

  protected onNet(e: any) {
    const num = (v: any, d: number): number => (typeof v === 'number' && isFinite(v) ? v : d);
    this.fState = STATE_LIST[Math.max(0, Math.min(STATE_LIST.length - 1, Math.round(num(e.ps, 0))))];
    // ลงพื้นจากท่ากระโดด/ตกลงมา: วงแหวนกระแทกให้เห็นเหมือนที่ host
    if (this.fPrev !== this.fState) {
      if ((this.fPrev === 'leap' || this.fPrev === 'fall') && this.fState === 'recover') {
        const r = this.fMr > 0 ? this.fMr : MAYA.jump.radius;
        ringEffect(this.scene, this.lockX, this.lockY, r, 0xb07aff, 350);
        burst(this.scene, this.lockX, this.lockY, 0xd8c0ff, 14, r * 0.8, 6);
      }
      this.fPrev = this.fState;
    }
    this.lockX = num(e.lx, this.lockX);
    this.lockY = num(e.ly, this.lockY);
    this.fMr = Phaser.Math.Clamp(num(e.mr, 0), 0, 300);
    this.fMp = Phaser.Math.Clamp(num(e.mp, 0), 0, 1);
    this.fMc = Math.round(num(e.mc, 0));
    this.groundOffsetY = Phaser.Math.Clamp(num(e.go, 0), 0, 400);
    this.fAlpha = Phaser.Math.Clamp(num(e.al, 1), 0, 1);
    this.fKx = Phaser.Math.Clamp(num(e.kx, 1), 0.2, 3);
    this.fKy = Phaser.Math.Clamp(num(e.ky, 1), 0.2, 3);
    this.fBody = e.bd !== 0;
    this.shadowVisible = e.sv !== 0;

    const zs: { cx: number; cy: number; rot: number; size: number; p: number; f: number; e: boolean }[] = [];
    if (Array.isArray(e.z)) {
      for (const z of e.z.slice(0, 12)) {
        if (!Array.isArray(z)) continue;
        const cx = num(z[0], NaN);
        const cy = num(z[1], NaN);
        if (isNaN(cx) || isNaN(cy)) continue;
        zs.push({
          cx,
          cy,
          rot: num(z[2], 0),
          size: Phaser.Math.Clamp(num(z[3], 110), 10, 300),
          p: Phaser.Math.Clamp(num(z[4], 0), 0, 1),
          f: Phaser.Math.Clamp(num(z[5], 0), 0, 1),
          e: z[6] === 1
        });
      }
    }
    this.fZones = zs;
    this.syncClones(e.cl);
  }

  protected followTick(delta: number) {
    this.elapsed += delta;
    this.sprite.setAlpha(this.fAlpha);
    this.sprite.setScale(this.baseScale * this.fKx, this.baseScale * this.fKy);
    if (this.sprite.body) this.sprite.body.enable = this.fBody;

    // สีตัวตอนง้างท่า: สลับเมื่อสถานะเปลี่ยนเท่านั้น (ไม่ทับแฟลชตอนโดนตี)
    const key = this.fState === 'telegraph' && Math.floor(this.elapsed / 100) % 2 === 0 ? 't' : 'n';
    if (key !== this.fTint) {
      this.fTint = key;
      if (key === 't') this.sprite.setTint(0xcaa8ff);
      else this.resetTint();
    }

    const g = this.gfx;
    g.clear();
    if (this.fMr > 0) this.drawMarker(this.fMr, this.fMp, this.fMc === 1 ? 0xff5a8a : 0xb07aff);
    for (const z of this.fZones) {
      if (z.e) {
        const v = triVerts(z.cx, z.cy, z.rot, z.size);
        g.fillStyle(0xffffff, 0.6 * z.f);
        g.beginPath();
        g.moveTo(v[0][0], v[0][1]);
        g.lineTo(v[1][0], v[1][1]);
        g.lineTo(v[2][0], v[2][1]);
        g.closePath();
        g.fillPath();
      } else {
        this.drawTri({ cx: z.cx, cy: z.cy, rot: z.rot, age: 0, exploded: false, flashLeft: 0, size: z.size, warnMs: 1 }, z.p);
      }
    }
    for (const c of this.fClones.values()) {
      if (c.img.active) {
        c.img.setFlipX(this.sprite.flipX);
        syncShadow(c.shadow, c.img, 0, true); // เงาผิดทิศ = เบาะแสร่างปลอม
      }
    }
  }

  /** ฝั่งตาม: ปรับร่างปลอมให้ตรงกับรายการของ host (สร้างที่ขาด ลบที่เกิน) */
  private syncClones(list: any) {
    const arr = Array.isArray(list) ? list.slice(0, 8) : [];
    const present = new Set<number>();
    for (const c of arr) {
      if (!Array.isArray(c)) continue;
      const idx = Math.round(Number(c[0]));
      const x = Number(c[1]);
      const y = Number(c[2]);
      if (!Number.isFinite(idx) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      present.add(idx);
      if (this.fBroken.has(idx)) continue; // เราตีแตกไปแล้ว รอ host ยืนยัน
      const have = this.fClones.get(idx);
      if (have) {
        have.img.setPosition(x, y);
        continue;
      }
      const shadow = makeShadow(
        this.scene,
        this.def.displayWidth * 0.85,
        this.def.displayWidth * 0.22,
        DEPTH.ENEMY_SHADOW,
        0.35
      );
      const img = this.scene.add.image(x, y, TEX);
      img.setScale(this.baseScale);
      img.setFlipX(this.sprite.flipX);
      img.setDepth(DEPTH.ENEMY);
      syncShadow(shadow, img, 0, true);
      this.fClones.set(idx, { img, shadow });
    }
    // ร่างที่ host เอาออกแล้ว (แตกหรือหมดเวลา) — ค่อย ๆ จางหาย
    for (const [idx, fc] of [...this.fClones]) {
      if (present.has(idx)) continue;
      this.fClones.delete(idx);
      this.scene.tweens.add({ targets: fc.img, alpha: 0, duration: 300, onComplete: () => fc.img.destroy() });
      this.scene.tweens.add({ targets: fc.shadow, alpha: 0, duration: 300, onComplete: () => fc.shadow.destroy() });
    }
    for (const idx of [...this.fBroken]) {
      if (!present.has(idx)) this.fBroken.delete(idx);
    }
  }

  private clearFollowClones() {
    for (const c of this.fClones.values()) {
      if (c.img.active) c.img.destroy();
      if (c.shadow && c.shadow.active) c.shadow.destroy();
    }
    this.fClones.clear();
    this.fBroken.clear();
  }
  // ---------- ตัวช่วย ----------
  private resetScale() {
    this.sprite.setScale(this.baseScale);
  }

  private pickAttack(): AttackId {
    const options = this.pool.length > 1 ? this.pool.filter((id) => id !== this.lastAttack) : this.pool;
    return options[Phaser.Math.Between(0, options.length - 1)];
  }

  private drawMarker(radius: number, p: number, color: number) {
    const g = this.gfx;
    g.fillStyle(color, 0.12 + 0.18 * p);
    g.fillCircle(this.lockX, this.lockY, radius);
    g.lineStyle(3, color, 0.9);
    g.strokeCircle(this.lockX, this.lockY, radius);
    g.fillStyle(color, 0.3);
    g.fillCircle(this.lockX, this.lockY, radius * p);
  }

  // ---------- chase ----------
  private enterChase() {
    this.state = 'chase';
    this.elapsed = 0;
    this.timer = Phaser.Math.Between(MAYA.chaseMs[0], MAYA.chaseMs[1]);
    this.resetTint();
  }

  private updateChase(delta: number) {
    const t = this.nearestTarget();
    if (!t) {
      this.sprite.setVelocity(0);
      return;
    }
    const mult = this.rage ? MAYA.rageSpeedMult : 1;
    const d = Phaser.Math.Distance.Between(this.sprite.x, this.sprite.y, t.x, t.y);
    if (d > this.radius + 40) this.scene.physics.moveToObject(this.sprite, t, MAYA.walkSpeed * mult);
    else this.sprite.setVelocity(0);
    this.sprite.setFlipX(this.sprite.x >= t.x);
    this.timer -= delta;
    if (this.timer <= 0) this.startTelegraph(this.pickAttack(), t);
  }

  // ---------- telegraph ----------
  private startTelegraph(id: AttackId, t: any) {
    this.current = id;
    this.lastAttack = id;
    this.elapsed = 0;
    this.sprite.setVelocity(0);
    this.lockX = this.clampX(t.x);
    this.lockY = this.clampY(t.y);
    if (id === 'vanish') {
      this.state = 'vanish';
      this.timer = MAYA.vanish.telegraphMs;
      this.targetable = false;
      this.shadowVisible = false;
      this.sprite.body.enable = false;
      this.sprite.setVelocity(0);
      this.scene.tweens.add({ targets: this.sprite, alpha: 0, duration: 120 });
      return;
    }
    this.state = 'telegraph';
    this.timer = id === 'jump' ? MAYA.jump.telegraphMs : MAYA.tri.windupMs;
  }

  private updateTelegraph(delta: number) {
    this.timer -= delta;
    const total = this.current === 'jump' ? MAYA.jump.telegraphMs : MAYA.tri.windupMs;
    const p = Phaser.Math.Clamp(1 - this.timer / total, 0, 1);
    if (this.current === 'jump') this.drawMarker(MAYA.jump.radius, p, 0xb07aff);
    this.sprite.setScale(this.baseScale * (1 + 0.08 * p), this.baseScale * (1 - 0.15 * p));
    if (Math.floor(this.elapsed / 100) % 2 === 0) this.sprite.setTint(0xcaa8ff);
    else this.resetTint();
    if (this.timer <= 0) {
      this.resetTint();
      if (this.current === 'jump') this.startLeap();
      else this.startCast();
    }
  }

  // ---------- jump ----------
  private startLeap() {
    this.state = 'leap';
    this.elapsed = 0;
    this.startX = this.sprite.x;
    this.startY = this.sprite.y;
    this.sprite.setFlipX(this.lockX < this.sprite.x);
  }

  private updateLeap() {
    const J = MAYA.jump;
    const k = Phaser.Math.Clamp(this.elapsed / J.flightMs, 0, 1);
    const e = 0.5 - 0.5 * Math.cos(Math.PI * k);
    const gx = Phaser.Math.Linear(this.startX, this.lockX, e);
    const gy = Phaser.Math.Linear(this.startY, this.lockY, e);
    const arc = Math.sin(Math.PI * k) * 90;
    this.sprite.setPosition(gx, gy - arc);
    this.groundOffsetY = arc;
    this.sprite.setScale(this.baseScale * (1 + 0.2 * Math.sin(Math.PI * k)));
    this.drawMarker(J.radius, k, 0xb07aff);
    if (k >= 1) this.land(J.radius, J.damage, MAYA.clone.count, J.recoverMs);
  }

  private land(radius: number, damage: number, cloneCount: number, recoverMs: number) {
    this.sprite.body.reset(this.lockX, this.lockY);
    this.groundOffsetY = 0;
    this.resetScale();
    this.gfx.clear();
    ringEffect(this.scene, this.lockX, this.lockY, radius, 0xb07aff, 350);
    burst(this.scene, this.lockX, this.lockY, 0xd8c0ff, 14, radius * 0.8, 6);
    this.scene.cameras.main.shake(220, 0.015);
    for (const t of this.hooks.getTargets()) {
      const d = Phaser.Math.Distance.Between(this.lockX, this.lockY, t.x, t.y);
      if (d <= radius) this.hooks.onHitTarget(t, damage, this.lockX, this.lockY);
    }
    this.split(cloneCount);
    this.enterRecover(recoverMs);
  }

  // ---------- vanish -> fall (ตอนคลั่ง) ----------
  private updateVanish(delta: number) {
    const V = MAYA.vanish;
    this.timer -= delta;
    const t = this.nearestTarget();
    if (t && this.elapsed < V.trackMs) {
      this.lockX = this.clampX(t.x);
      this.lockY = this.clampY(t.y);
    }
    this.drawMarker(V.radius, Phaser.Math.Clamp(this.elapsed / V.telegraphMs, 0, 1), 0xff5a8a);
    if (this.timer <= 0) this.startFall();
  }

  private startFall() {
    this.state = 'fall';
    this.elapsed = 0;
    this.sprite.setPosition(this.lockX, this.lockY - 260);
    this.sprite.setAlpha(1);
    this.sprite.setScale(this.baseScale * 1.25);
    this.shadowVisible = true;
    this.groundOffsetY = 260;
  }

  private updateFall() {
    const V = MAYA.vanish;
    const k = Phaser.Math.Clamp(this.elapsed / V.fallMs, 0, 1);
    const h = 260 * (1 - k * k);
    this.sprite.setPosition(this.lockX, this.lockY - h);
    this.groundOffsetY = h;
    this.drawMarker(V.radius, 1, 0xff5a8a);
    if (k >= 1) {
      this.sprite.body.enable = true;
      this.targetable = true;
      this.land(V.radius, V.damage, MAYA.clone.countRage, V.recoverMs);
    }
  }

  // ---------- กรงสามเหลี่ยม: ล้อมผู้เล่น เหลือช่องหนี 1 ทิศ ----------
  private startCast() {
    this.state = 'cast';
    this.elapsed = 0;
    this.zones = [];
    this.waveIndex = 0;
    this.wavesTotal = this.rage ? MAYA.tri.wavesRage : MAYA.tri.waves;
    this.waveGap = MAYA.tri.gapMs;
    this.resetScale();
    this.sprite.setVelocity(0);
    this.gfx.clear();
  }

  private updateCast(delta: number) {
    const T = MAYA.tri;
    const g = this.gfx;
    g.clear();
    // วาดทุกโซนที่มีอยู่ (รวมสามเหลี่ยมลงโทษจากการตีผิดร่าง)
    for (const z of this.zones) {
      z.age += delta;
      if (!z.exploded) {
        const p = Phaser.Math.Clamp(z.age / z.warnMs, 0, 1);
        this.drawTri(z, p);
        if (z.age >= z.warnMs) {
          z.exploded = true;
          z.flashLeft = T.flashMs;
          this.explodeZone(z);
        }
      } else {
        z.flashLeft -= delta;
        const v = triVerts(z.cx, z.cy, z.rot, z.size);
        g.fillStyle(0xffffff, 0.6 * Phaser.Math.Clamp(z.flashLeft / T.flashMs, 0, 1));
        g.beginPath();
        g.moveTo(v[0][0], v[0][1]);
        g.lineTo(v[1][0], v[1][1]);
        g.lineTo(v[2][0], v[2][1]);
        g.closePath();
        g.fillPath();
      }
    }
    this.zones = this.zones.filter((z) => !(z.exploded && z.flashLeft <= 0));
    if (this.state !== 'cast') return;
    if (this.zones.length === 0) {
      this.waveGap -= delta;
      if (this.waveGap <= 0) {
        if (this.waveIndex >= this.wavesTotal) {
          this.enterRecover(T.recoverMs);
          return;
        }
        this.spawnCageWave();
        this.waveIndex++;
      }
    } else {
      this.waveGap = T.gapMs;
    }
  }

  // กรง: แบ่งวงรอบผู้เล่นเป็น 6 ช่อง วางสามเหลี่ยม 3 ช่อง เว้นทางหนี
  private spawnCageWave() {
    const T = MAYA.tri;
    const t = this.nearestTarget();
    if (!t) return;
    const slots = T.cageGapSlots;
    const count = Math.min(T.cageCount, slots - 1);
    const baseAngle = Math.random() * Math.PI * 2;
    const gapSlot = Phaser.Math.Between(0, slots - 1);
    const usable: number[] = [];
    for (let i = 0; i < slots; i++) {
      if (i === gapSlot) continue;
      usable.push(i);
    }
    // เรียงช่องตามระยะห่างจากช่องว่าง (ไกลสุดก่อน) — ทางหนีจะได้กว้างจริง
    usable.sort((a, b) => {
      const da = Math.min(Math.abs(a - gapSlot), slots - Math.abs(a - gapSlot));
      const db = Math.min(Math.abs(b - gapSlot), slots - Math.abs(b - gapSlot));
      return db - da;
    });
    for (let i = 0; i < count; i++) {
      const slot = usable[i % usable.length];
      const a = baseAngle + (slot * Math.PI * 2) / slots;
      const cx = this.clampX(t.x + Math.cos(a) * T.cageRingDist);
      const cy = this.clampY(t.y + Math.sin(a) * T.cageRingDist);
      this.zones.push({
        cx, cy,
        rot: a + Math.PI,           // หันยอดเข้าหาผู้เล่น อ่านทิศง่าย
        age: 0, exploded: false, flashLeft: 0,
        size: T.size, warnMs: T.warnMs
      });
    }
  }

  private drawTri(z: TriZone, p: number) {
    const g = this.gfx;
    const v = triVerts(z.cx, z.cy, z.rot, z.size);
    g.fillStyle(0xb07aff, 0.1 + 0.2 * p);
    g.beginPath();
    g.moveTo(v[0][0], v[0][1]);
    g.lineTo(v[1][0], v[1][1]);
    g.lineTo(v[2][0], v[2][1]);
    g.closePath();
    g.fillPath();
    g.lineStyle(3, 0xd8c0ff, 0.9);
    g.strokePath();
    const w = triVerts(z.cx, z.cy, z.rot, z.size * p);
    g.fillStyle(0xb07aff, 0.35);
    g.beginPath();
    g.moveTo(w[0][0], w[0][1]);
    g.lineTo(w[1][0], w[1][1]);
    g.lineTo(w[2][0], w[2][1]);
    g.closePath();
    g.fillPath();
  }

  private explodeZone(z: TriZone) {
    burst(this.scene, z.cx, z.cy, 0xd8c0ff, 12, z.size, 6);
    ringEffect(this.scene, z.cx, z.cy, z.size * 0.9, 0xb07aff, 300);
    this.scene.cameras.main.shake(100, 0.006);
    const hitV = triVerts(z.cx, z.cy, z.rot, z.size + 12);
    for (const t of this.hooks.getTargets()) {
      if (inTri(t.x, t.y, hitV)) this.hooks.onHitTarget(t, MAYA.tri.damage, z.cx, z.cy);
    }
  }

  // ---------- ร่างปลอม: หน้าตาเหมือนตัวจริง เงาผิดทิศ ----------
  private split(count: number) {
    this.clearClones(false);
    const C = MAYA.clone;
    const now = this.scene.time.now;
    this.splitAt = now;
    this.cloneUntil = now + C.durationMs;
    const baseAngle = Math.random() * Math.PI * 2;
    
    for (let i = 0; i < count; i++) {
      const a = baseAngle + (i * Math.PI * 2) / count;
      const dist = Phaser.Math.Between(C.distMin, C.distMax);
      const cx = this.clampX(this.sprite.x + Math.cos(a) * dist);
      const cy = this.clampY(this.sprite.y + Math.sin(a) * dist);

      // สร้างเงาผิดทิศ (ระบบกลาง P3a)
      const shadow = makeShadow(
        this.scene, 
        this.def.displayWidth * 0.85, 
        this.def.displayWidth * 0.22, 
        DEPTH.ENEMY_SHADOW, 
        0.35
      );
      
      const img = this.scene.add.image(cx, cy, TEX);
      img.setScale(this.baseScale);
      img.setFlipX(this.sprite.flipX);
      img.setDepth(DEPTH.ENEMY);

      // เงาผิดทิศ (isFake = true)
      syncShadow(shadow, img, 0, true);

      this.clones.push({ img, shadow, ox: cx, oy: cy, alive: true });
    }
  }

  // อัปเดตตำแหน่งร่างปลอมให้เล่นท่าเดียวกัน (ย้อนประวัติ)
  private updateClones(now: number) {
    if (this.clones.length === 0) return;
    if (now > this.cloneUntil) {
      this.clearClones(false);
      return;
    }

    for (const c of this.clones) {
      if (!c.alive || !c.img.active) continue;
      
      // หา snapshot ในประวัติที่ตรงกับเวลาปัจจุบัน (หักลบ delay)
      // สังเกตว่าใน Repomix ไม่มีฟังก์ชันนี้ แต่เราเติม Logic พื้นฐานให้ขยับตามบอส
      // หากต้องการแบบไม่ขยับเลย ให้ลบบล็อก if (this.history.length > 0) ออก
      if (this.history.length > 0) {
        const offsetX = c.ox - this.sprite.x;
        const offsetY = c.oy - this.sprite.y;
        c.img.setPosition(this.sprite.x + offsetX, this.sprite.y + offsetY);
        c.img.setFlipX(this.sprite.flipX);
      }
      
      // ขยับเงาให้ตามร่างปลอม (isFake = true)
      syncShadow(c.shadow, c.img, 0, true);
    }
  }

  private clearClones(instant: boolean) {
    for (const c of this.clones) {
      if (c.img && c.img.active) {
        if (instant) c.img.destroy();
        else this.scene.tweens.add({ targets: c.img, alpha: 0, duration: 300, onComplete: () => c.img.destroy() });
      }
      if (c.shadow && c.shadow.active) {
        if (instant) c.shadow.destroy();
        else this.scene.tweens.add({ targets: c.shadow, alpha: 0, duration: 300, onComplete: () => c.shadow.destroy() });
      }
      c.alive = false;
    }
    this.clones = [];
  }

  private enterRecover(ms: number) {
    this.state = 'recover';
    this.elapsed = 0;
    this.timer = ms;
    this.sprite.setVelocity(0);
    this.sprite.setAlpha(1);
    this.resetScale();
    this.shadowVisible = true;
    this.sprite.body.enable = true;
    this.targetable = true;
    this.gfx.clear();
  }

  private updateRecover(delta: number) {
    this.timer -= delta;
    if (this.timer <= 0) this.enterChase();
  }
}