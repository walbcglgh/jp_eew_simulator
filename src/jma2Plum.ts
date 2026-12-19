import { epicentralDistance } from "./distance";
import { Hypocenter } from "./jma1Hypocenter";
import { Jma2Data, Jma2Hypocenter, ScriptStop } from "./jma2Hypocenter";
import { longPeriod } from "./longPeriod";
import { intensityRequest, shindoJma2 } from "./shindo";
import { arrivalRadius, travelTime } from "./travelTime";

/** 地域（予想震度の区分）数 */
const AREAS = 192;
/** 警報・レベル法の最小距離 (km) */
const MIN_DISTANCE = 3;
/** 警報を出さない閾値に使う最低観測点数 */
const MIN_PREDICT_COUNT = 2;

/**
 * 疑似気象庁2 Plum 法的資料。繼承 {@link Jma2Data}，另加入予想震度計算所需的觀測點與地域資料。
 * 陣列皆為 0-based（地域番号 0..191）。
 */
export interface PlumData extends Jma2Data {
  /** 5-JMAEEW震度観測点緯度（4368 點） */
  intensityLat: readonly number[];
  /** 5-JMAEEW震度観測点経度 */
  intensityLon: readonly number[];
  /** 所屬地域番号（0..191） */
  intensityArea: readonly number[];
  /** 5-JMA地盤増幅率 */
  intensityAmp: readonly number[];
  /** 3-JMAEEW毎フレーム計測震度（4368 點） */
  measuredFrame: readonly number[];
  /** 3-JMAEEW計測震度イベントごと（平坦化，位置 = 觀測點n × 地震数 + ID−1） */
  measuredEvent: readonly number[];
  /** 3-JMAEEW毎フレーム計算減少も（1361 點） */
  decreasesFrame: readonly number[];
  /** 3-JMAEEW毎フレーム計算減少もイベントごと（平坦化，位置同 decreases）。由上游的毎フレーム更新寫入，本模組只讀取。 */
  decreasesEvent: readonly number[];
  /** 長周期用定数（長 3N） */
  longConstants: readonly number[];
  /** 設定10：true 為統合（合併）模式，僅處理第 1 地震並使用毎フレーム計測震度 */
  combined: boolean;
}

/**
 * 2-EEW情報（每地震一組）。欄位名對應原專案的 EEW 清單。
 * 未發表時 lat/lon/mag/origin/flag7/reportNo 為 ""。
 */
export interface EewRecord {
  /** 発表中（原 EEW+1） */
  announced: boolean;
  /** 震源緯度（原 EEW+2） */
  lat: number | "";
  /** 震源経度（原 EEW+3） */
  lon: number | "";
  /** 震源深さ km（原 EEW+4） */
  depth: number;
  /** マグニチュード（原 EEW+5） */
  mag: number | "";
  /** 予想震度（原 EEW+6；11 為未確定） */
  level: number;
  /** 旗標（原 EEW+7；0 為無效，"" 為未設定） */
  flag7: number | "";
  /** 発生時刻（原 EEW+9） */
  origin: number | "";
  /** P 波到達円半径（原 EEW+10） */
  pRadius: number;
  /** S 波到達円半径（原 EEW+11） */
  sRadius: number;
  /** 進��比率（原 EEW+12） */
  ratio: number;
  /** 地名コード（原 EEW+8） */
  areaCode: number | string | "";
  /** Mフラグ/付加情報（原 EEW+13） */
  mFlag: number | string | "";
  /** 警報旗（原 EEW+14） */
  alarm: number;
  /** 長周期地震動階級（原 EEW+16；由 IPF 路線寫入，Plum 本身不寫入） */
  longLevel: number;
  /** 報番号（原 EEW+15；"" 或數字） */
  reportNo: number | "";
}

function emptyRecord(): EewRecord {
  return {
    announced: false,
    lat: "",
    lon: "",
    depth: 0,
    mag: "",
    level: 0,
    flag7: "",
    areaCode: "",
    origin: "",
    pRadius: 0,
    sRadius: 0,
    ratio: 0,
    mFlag: "",
    alarm: 0,
    longLevel: 0,
    reportNo: "",
  };
}

/** Scratch 的 `round(x*10)/10`：取到小數一位。 */
function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 疑似気象庁2 Plum 法（予想震度計算、レベル法、Plum 追加、EEW 計算、警報判定）。
 * 對應原專案「緊急地震速報(Plum法)」與其子積木。
 */
export class JmaPlum {
  /** 2-EEW情報（位置 = ID−1）。 */
  readonly eew: EewRecord[];
  /** 最近一次 predict 的計算結果震度（原 計算結果:震度） */
  private calcInt = 0;
  /** 最近一次 predict 的計算結果長周期（原 計算結果:長周期） */
  private calcLong = 0;
  /** 最近一次 predict 的内部最大震度（原 内部最大震度） */
  private internalMax = 0;
  /** 各地震的最大予想震度（原 最大予想震度；位置 = ID−1） */
  private readonly maxInt: number[];
  /** 予想震度（持續、位置 = (ID−1)×192 + 地域−1 ） */
  private readonly predInt: Float64Array;
  /** 予想長周期地震動（持續、同上） */
  private readonly predLong: Float64Array;
  /** 予想震度 震度階級気象庁内部（持續、同上） */
  private readonly kishouInternal: Float64Array;
  /** 予想震度 震度階級気象庁（公開、同上） */
  private readonly kishouPublic: Float64Array;
  /** 警報発表済み（持續、同上） */
  private readonly alarmed: Uint8Array;
  /** 最近一次的読み上げ内容（原 #読み上げ内容）；模擬用 */
  private lastRead: "eew" | "alarm" | "" = "";

  constructor(
    private readonly data: PlumData,
    private readonly hypo: Jma2Hypocenter,
  ) {
    const nQ = data.quakeCount;
    this.eew = Array.from({ length: nQ }, emptyRecord);
    this.maxInt = new Array<number>(nQ).fill(0);
    this.predInt = new Float64Array(nQ * AREAS);
    this.predLong = new Float64Array(nQ * AREAS);
    this.kishouInternal = new Float64Array(nQ * AREAS);
    this.kishouPublic = new Float64Array(nQ * AREAS);
    this.alarmed = new Uint8Array(nQ * AREAS);
  }

  /** 最近一次的読み上げ内容（"eew" / "alarm" / ""）。 */
  get lastReadContent(): "eew" | "alarm" | "" {
    return this.lastRead;
  }

  /** 最近一次 predict 的計算結果震度（原 計算結果:震度）。 */
  get resultIntensity(): number {
    return this.calcInt;
  }

  /** 最近一次 predict 的計算結果長周期（原 計算結果:長周期）。 */
  get resultLongPeriod(): number {
    return this.calcLong;
  }

  /** 最近一次 predict 的内部最大震度（原 内部最大震度）。 */
  get internalMaxIntensity(): number {
    return this.internalMax;
  }

  /** 4-予想震度震度階級気象庁内部（位置 = (ID-1)*192 + area）。 */
  getKishouInternal(id: number): Float64Array {
    const off = (id - 1) * AREAS;
    return this.kishouInternal.subarray(off, off + AREAS);
  }

  /** 4-予想長周期地震動（公開、位置 = (ID-1)*192 + area）。 */
  getPredictedLong(id: number): Float64Array {
    const off = (id - 1) * AREAS;
    return this.predLong.subarray(off, off + AREAS);
  }

  /**
   * 原專案「緊急地震速報(Plum法)」的一次呼叫。
   * @param now 現在時刻（秒）
   * @param magnitude 推定マグニチュード
   */
  update(now: number, magnitude: number): void {
    const nQ = this.data.quakeCount;
    if (this.data.combined) {
      const rec = this.eew[0];
      if (!(rec.reportNo !== "" && rec.reportNo >= 999) && rec.flag7 !== 0) {
        this.process(1, now, magnitude);
      }
      return;
    }
    for (let id = 1; id <= nQ; id++) {
      const rec = this.eew[id - 1];
      if (rec.reportNo !== "" && rec.reportNo >= 999) continue;
      if (rec.flag7 === 0) continue;
      if (rec.lat === "" && rec.lon !== "") continue;
      this.process(id, now, magnitude);
    }
  }

  /** 單一地震的處理；ScriptStop 只中止該地震（原專案為整個 thread，移植時於此捕捉）。 */
  private process(id: number, now: number, magnitude: number): void {
    try {
      this.runQuake(id, now, magnitude);
    } catch (e) {
      if (!(e instanceof ScriptStop)) throw e;
    }
  }

  private runQuake(id: number, now: number, magnitude: number): void {
    this.hypo.detectInitial(id);
    this.countPredicted(id, now, true);
    const anchor = this.hypo.anchors[id - 1];
    const base = (id - 1) * 4;
    const sStation = this.hypo.initial[base + 2];
    const sTime = this.hypo.initial[base + 3];
    const rec = this.eew[id - 1];

    if (anchor !== null && sStation !== "" && rec.flag7 !== 0) {
      const nQ = this.data.quakeCount;
      const decFrame = this.data.decreasesFrame[sStation - 1];
      const decEv = this.data.decreasesEvent[(sStation - 1) * nQ + (id - 1)];
      if (!(decFrame > decEv)) {
        this.predict(id, true, false, now, magnitude, anchor);
        const elapsed = now - (sTime as number);
        if (elapsed > 4 && decEv > 4.8) this.levelMethod(id, sStation, sTime as number);
        if (elapsed > 4.5 && this.internalMax > 2) {
          this.plumAdd(id, now, magnitude, anchor, sStation, sTime as number);
        }
      }
    }
    this.eewCalc(id, now);
  }

  /**
   * 對應「使用観測点数」：計算予想發生時刻清單。
   * @param plumSeparated 原 Plum法分離。false（IPF）時不套用 frame/event 減少比較，只允許 decreases<-1 或初期検知ID。
   */
  countPredicted(id: number, now: number, plumSeparated = true): void {
    const nQ = this.data.quakeCount;
    let count = 0;
    for (let n = 1; n <= this.hypo.stationCount; n++) {
      const index = (n - 1) * nQ + (id - 1);
      const decFrame = this.data.decreasesFrame[n - 1];
      const usable =
        this.data.decreases[index] < -1 ||
        this.data.initialDetectIds[n - 1] === id ||
        (plumSeparated && !(decFrame > this.data.decreasesEvent[index]));
      if (!usable) continue;
      const t = this.data.detectTimes[index];
      if (t === undefined || t === "") continue;
      if (now - t > 2) count++;
    }
    this.hypo.setPredictedCount(count);
  }

  /**
   * 對應「予想震度計算」。
   * @param waveOnly true：僅使用波面傳播非減衰的震度（不含震源由來）
   * @param update true：更新持續的予想震度與長周期（觀測點數 ≥ 2 時）
   */
  predict(
    id: number,
    waveOnly: boolean,
    update: boolean,
    now: number,
    magnitude: number,
    anchor: Hypocenter,
  ): void {
    const nQ = this.data.quakeCount;
    const off = (id - 1) * AREAS;
    const predCount = this.hypo.predictedCount;

    if (update) {
      this.predInt.fill(0, off, off + AREAS);
      this.kishouPublic.fill(0, off, off + AREAS);
      this.predLong.fill(0, off, off + AREAS);
    }
    this.kishouInternal.fill(0, off, off + AREAS);
    const src = new Float64Array(AREAS);
    const wave = new Float64Array(AREAS);
    const lng = new Float64Array(AREAS);
    this.calcInt = 0;
    this.calcLong = 0;
    this.internalMax = 0;

    const { intensityLat, intensityLon, intensityArea, intensityAmp } = this.data;
    for (let n = 0; n < intensityLat.length; n++) {
      const area = intensityArea[n];
      const measured = this.data.combined
        ? this.data.measuredFrame[n]
        : this.data.measuredEvent[n * nQ + (id - 1)];
      if (measured - 0.2 > 2.5) {
        const req = intensityRequest(measured - 0.2);
        if (req > wave[area]) wave[area] = req;
      }

      const dist = Math.max(
        epicentralDistance(intensityLat[n], intensityLon[n], anchor.lat, anchor.lon),
        MIN_DISTANCE,
      );
      const amp = intensityAmp[n];
      const shindo = intensityRequest(shindoJma2(magnitude, anchor.depth, dist, amp));
      if (shindo > src[area]) src[area] = shindo;
      const lp = longPeriod(magnitude, anchor.depth, dist, amp, this.data.longConstants, true);
      if (lp > lng[area]) lng[area] = lp;
    }

    const gated = !(anchor.depth > 150 || isFlagSet(this.eew[id - 1]));
    for (let a = 0; a < AREAS; a++) {
      const k = off + a;
      if (!waveOnly && src[a] > this.internalMax) this.internalMax = src[a];
      if (wave[a] > this.internalMax) this.internalMax = wave[a];

      if (gated) {
        if (lng[a] > this.calcLong) this.calcLong = lng[a];
        if (!waveOnly) {
          if (src[a] > this.calcInt) this.calcInt = src[a];
          if (lng[a] > this.predLong[k]) this.predLong[k] = lng[a];
          if (src[a] > this.predInt[k]) this.predInt[k] = src[a];
        }
      }
      if (wave[a] > this.calcInt) this.calcInt = wave[a];
      if (wave[a] > this.predInt[k]) this.predInt[k] = wave[a];
      if (this.predInt[k] > 3 || this.predLong[k] > 0) {
        this.kishouInternal[k] = this.predInt[k];
      }
      if (update) {
        this.kishouPublic[k] = this.kishouInternal[k];
      }
    }

    this.alarmCheck(id, now, predCount);
  }

  /** 對應 predict 末尾的警報判定：發表中且予想震度 4 或長周期 2 超過時，設定警報；已警報則中止。 */
  alarmCheck(id: number, now: number, predCount: number): void {
    const rec = this.eew[id - 1];
    const off = (id - 1) * AREAS;
    // 原專案：多目的文字0 = 2-EEW初期揺れ検知番号と時刻[震源オフセ+1]（P 時刻）；holdLong = predCount<3 && (0-現在の時刻-pTime)<15
    const pTime = Number(this.hypo.initial[(id - 1) * 4 + 1]);
    const holdLong = predCount < 3 && (now - pTime) < 15;

    if (rec.announced && ((rec.level > 4 && rec.level < 10) || rec.longLevel > 2)) {
      let flag = false;
      for (let a = 0; a < AREAS; a++) {
        const k = off + a;
        if (this.alarmed[k]) continue;
        if (this.predInt[k] > 4 || (this.predLong[k] > 2 && !holdLong)) {
          flag = true;
          break;
        }
      }
      if (flag) {
        for (let a = 0; a < AREAS; a++) {
          const k = off + a;
          if (this.predInt[k] > 3 || (this.predLong[k] > 2 && !holdLong)) this.alarmed[k] = 1;
        }
        this.lastRead = "alarm";
      }
    }

    rec.alarm = 0;
    for (let a = 0; a < AREAS; a++) {
      if (this.alarmed[off + a]) {
        rec.alarm = 1;
        throw new ScriptStop();
      }
    }
  }

  /** 對應「レベル法」：尚未發表時，以 S 初期觀測點的位置發表震度 5 的臨時情報。 */
  private levelMethod(id: number, sStation: number, sTime: number): void {
    const rec = this.eew[id - 1];
    if (rec.announced) return;
    rec.announced = true;
    rec.lat = roundTenth(this.data.stationLat[sStation - 1]);
    rec.lon = roundTenth(this.data.stationLon[sStation - 1]);
    rec.depth = 10;
    rec.mag = 0;
    rec.level = 5;
    rec.flag7 = 1;
    rec.origin = Math.round(sTime);
    rec.reportNo = 1;
  }

  /** 對應「Plum 追加」：以 predict 的結果發表（或升級為 M1.0）的情報。 */
  private plumAdd(
    id: number,
    now: number,
    magnitude: number,
    anchor: Hypocenter,
    sStation: number,
    sTime: number,
  ): void {
    const rec = this.eew[id - 1];
    rec.level = this.hypo.predictedCount < MIN_PREDICT_COUNT ? 11 : this.calcInt;
    this.predict(id, true, true, now, magnitude, anchor);
    if ((rec.mag === 0 && rec.flag7 !== "" && rec.flag7 !== 0) || !rec.announced) {
      rec.announced = true;
      rec.lat = roundTenth(this.data.stationLat[sStation - 1]);
      rec.lon = roundTenth(this.data.stationLon[sStation - 1]);
      rec.depth = 10;
      rec.mag = 1.0;
      rec.flag7 = 1;
      rec.origin = Math.round(sTime);
      rec.reportNo = 1;
    }
  }

  /** 對應「EEW 計算」：更新最大予想震度與到達円半径、進捗比率；超出範圍則取消發表。 */
  eewCalc(id: number, now: number): void {
    const rec = this.eew[id - 1];
    if (!rec.announced) return;
    const lvl = rec.level > 9 ? -1 : rec.level;
    const diff = lvl - this.maxInt[id - 1];
    if ((diff > 0 || diff < -1) && this.lastRead !== "alarm") {
      this.lastRead = "eew";
      this.maxInt[id - 1] = lvl;
    }

    const origin = rec.origin === "" ? 0 : rec.origin;
    const elapsed = now - origin;
    rec.pRadius = arrivalRadius(elapsed, rec.depth, "P");
    rec.sRadius = arrivalRadius(elapsed, rec.depth, "S");
    if (rec.sRadius > 1500) {
      rec.announced = false;
      rec.lat = "";
    }
    if (rec.sRadius > 0) {
      rec.ratio = arrivalRadius(elapsed - 60, rec.depth, "S");
    } else {
      const p0 = travelTime(0, rec.depth, "P");
      const s0 = travelTime(0, rec.depth, "S");
      rec.ratio = (elapsed - p0) / (s0 - p0);
    }
  }
}

/** 旗標 flag7 是否為真（Scratch 的真假：非 "" 且非 0）。 */
function isFlagSet(rec: EewRecord): boolean {
  return rec.flag7 !== "" && rec.flag7 !== 0;
}
