import { epicentralDistance } from "./distance";
import { Jma2Hypocenter, ScriptStop } from "./jma2Hypocenter";
import { JmaPlum, PlumData } from "./jma2Plum";
import { estimateMagnitudeJma2 } from "./magnitude";
import { arrivalRadius, travelTime } from "./travelTime";

const AREAS = 192;

/** IPF 震源（對應 2-EEW震源 每地震 7 格中的主要欄位；1-based offset: +1=lon,+2=lat,+3=depth,+4=origin）。 */
export interface IpfSource {
  lat: number;
  lon: number;
  depth: number;
  origin: number;
}

/** マグニチュード前提作成所需的每地震更新狀態（對應 2-EEW更新）。 */
export interface IpfQuakeUpdate {
  /** 原 2-EEW更新[震源n*3]：P/S 最大振幅（計測震度）記錄 */
  maxAmp: number | "";
}

/** IPF 用設定。 */
export interface IpfSettings {
  /** 設定6：是否包含海上 225 點（true=含む） */
  includeSeaStations: boolean;
  /** 設定10：統合モード（最大震度ID指定でID空を使う） */
  combinedMode: boolean;
  /** 5-陸コード（EEW+8 が含まれるなら厳しめの震源差分閾値） */
  landCodes: ReadonlySet<number | string>;
}

/** IPF 狀態（跨呼叫持續）。 */
export class Jma2IpfState {
  caUpdateTime = 0;
  /** @緊急地震速報予想震度 */
  warnPredJoin = "";
  estimatedMagnitude = 0;
  pWaveMaxAmpTime = 0;
  /** 每地震的 2-EEW更新（index = id-1） */
  readonly updates: IpfQuakeUpdate[];

  constructor(quakeCount: number) {
    this.updates = Array.from({ length: quakeCount }, () => ({ maxAmp: "" as number | "" }));
  }
}

/** 最大震度ID指定の結果（6-JMAリアルタイム震度等情報 相当）。 */
export interface MaxIntensityResult {
  maxFrame: number; // [1]
  maxFrameStation: number; // [2] 1-based station
  maxEvent: number; // [3]
  maxEventStation: number; // [4]
  maxFrameLand: number; // [5]
  maxFrameLandStation: number; // [6]
}

function emptyMax(): MaxIntensityResult {
  return { maxFrame: 0, maxFrameStation: 0, maxEvent: 0, maxEventStation: 0, maxFrameLand: 0, maxFrameLandStation: 0 };
}

/**
 * 疑似気象庁2 IPF法（緊急地震速報(IPF法) / 緊急地震速報IPF法予報更新）。
 * 副作用（音、タブ、地名 lookup、読み上げ、警報県/地方）は呼び出し側へ委ねる。
 */
export class Jma2Ipf {
  constructor(
    private readonly data: PlumData,
    private readonly hypo: Jma2Hypocenter,
    private readonly plum: JmaPlum,
    private readonly settings: IpfSettings,
    readonly state: Jma2IpfState,
  ) {}

  /**
   * 最大震度ID指定。ID が null のとき統合（毎フレーム）モード。
   * 原專案の 6-JMAリアルタイム震度等情報[1..6] を返す。
   */
  maxIntensityId(id: number | null, separateRemoval: boolean): MaxIntensityResult {
    const nQ = this.data.quakeCount;
    const res = emptyMax();
    const stationLen = this.data.intensityLat.length;
    const limit1137 = (n: number) => n < 1137 || this.settings.includeSeaStations;

    if (id === null) {
      // ID空: 毎フレーム（原專案: 観測点n は 1..stationLen）
      for (let n = 1; n <= stationLen; n++) {
        const frame = this.data.measuredFrame[n - 1] ?? 0;
        const evFlat = this.data.measuredEvent[n - 1] ?? 0; // 原文のまま（ID空時のフラット参照）
        if (limit1137(n)) {
          if (res.maxFrame < frame) { res.maxFrame = frame; res.maxFrameStation = n; }
        }
        // 原專案: [3] は frame と比較するが代入はイベントごと
        if (res.maxEvent < frame) { res.maxEvent = evFlat; res.maxEventStation = n; }
        if (n < 1137) {
          if (res.maxFrameLand < frame) { res.maxFrameLand = frame; res.maxFrameLandStation = n; }
        }
      }
      return res;
    }

    // ID指定: 観測点n は $ID から始め各回 +nQ（イベントごとフラット index）
    let obsN = id; // 1-based flat index
    for (let n = 1; n <= stationLen; n++) {
      const idx = (n - 1) * nQ + (id - 1);
      const ev = this.data.measuredEvent[idx] ?? 0;
      const decEv = this.data.decreasesEvent[idx] ?? 0;
      const decFrame = this.data.decreasesFrame[n - 1] ?? 0;
      const initialId = this.data.initialDetectIds[n - 1];
      const usable =
        !separateRemoval ||
        decEv < -1 ||
        initialId === id ||
        !(decFrame > decEv);
      if (usable) {
        if (limit1137(n)) {
          if (res.maxFrame < ev) { res.maxFrame = ev; res.maxFrameStation = n; }
        }
        if (res.maxEvent < ev) { res.maxEvent = ev; res.maxEventStation = n; }
        if (n < 1137) {
          if (res.maxFrameLand < ev) { res.maxFrameLand = ev; res.maxFrameLandStation = n; }
        }
      }
      obsN += nQ;
      void obsN;
    }
    return res;
  }

  /**
   * マグニチュード前提作成。推定マグニチュードと2-EEW情報[+13](Mフラグ)等を更新する。
   * 原專案の手続きを忠実に移植（UI/音は除く）。
   */
  magnitudePremise(id: number, eewOffset: number, originOffset: number, source: IpfSource, now: number): void {
    const eew = this.plum.eew[id - 1];
    const max = this.maxIntensityId(this.settings.combinedMode ? null : id, false);

    const stationN = max.maxFrameStation; // 1-based
    const stLat = this.data.stationLat[Math.max(0, stationN - 1)] ?? 0;
    const stLon = this.data.stationLon[Math.max(0, stationN - 1)] ?? 0;
    let epicDist = epicentralDistance(source.lat, source.lon, stLat, stLon);
    const sTime = travelTime(epicDist, source.depth, "S");
    const sRatio = sTime > 0 ? (now - source.origin) / sTime : 0;
    // 走時到達円（原專案で呼び出しのみ）
    void arrivalRadius(Math.max(0, now - source.origin), source.depth, "P");
    void arrivalRadius(Math.max(0, now - source.origin), source.depth, "S");

    if (epicDist < 3) epicDist = 3;

    const upd = this.state.updates[id - 1] ?? { maxAmp: "" as number | "" };
    const prevAmp = (upd.maxAmp === "" ? 0 : upd.maxAmp) as number;
    const amp = 1;
    // 原專案: マグニチュード推定(震央距離, 2-EEW更新[震源n*3], 震源depth, 1, not) — 強制P相=not(空)=true
    const fixedM = estimateMagnitudeJma2(prevAmp, source.depth, epicDist, amp, sRatio, true);
    // 原專案: マグニチュード推定(震央距離, 6-JMAリアルタイム震度等情報[1], 震源depth, 1, <empty>) — 強制P相=false
    this.state.estimatedMagnitude = estimateMagnitudeJma2(max.maxFrame, source.depth, epicDist, amp, sRatio, false);

    if (sRatio < 0.9) {
      upd.maxAmp = max.maxFrame;
      this.state.pWaveMaxAmpTime = now;
    }

    const sResult = travelTime(epicDist, source.depth, "S");
    const pInitialTime = Number(this.hypo.initial[(id - 1) * 4 + 1]) || 0; // P時刻
    const origin = source.origin;
    const cond =
      this.state.estimatedMagnitude > fixedM ||
      ((origin + sResult) + (this.state.pWaveMaxAmpTime - pInitialTime) < now);

    if (cond) {
      if (sRatio < 0.9) {
        eew.mFlag = "1";
      } else {
        eew.mFlag = "3";
        upd.maxAmp = "";
      }
    } else {
      this.state.estimatedMagnitude = fixedM;
      eew.mFlag = "2";
    }

    // 2-EEW更新 slot is kept in state.updates
    this.state.updates[id - 1] = upd;
    void eewOffset; void originOffset;
  }

  /** 緊急地震速報(IPF法) 本体。原專案の手続きを忠実に移植（UI副作用は除く）。 */
  ipf(id: number, eewOffset: number, originOffset: number, source: IpfSource, now: number): void {
    try {
      this.ipfCore(id, eewOffset, originOffset, source, now);
    } catch (e) {
      if (!(e instanceof ScriptStop)) throw e;
    }
  }

  private ipfCore(id: number, eewOffset: number, originOffset: number, source: IpfSource, now: number): void {
    const eew = this.plum.eew[id - 1];
    if (eew.reportNo !== "" && !Number.isFinite(Number(eew.reportNo))) {
      throw new ScriptStop();
    }

    this.magnitudePremise(id, eewOffset, originOffset, source, now);
    this.plum.countPredicted(id, now, false);
    const anchor = this.hypo.anchors[id - 1];
    if (anchor) {
      this.plum.predict(id, false, false, now, this.state.estimatedMagnitude, anchor);
    }

    const sTime = Number(this.hypo.initial[(id - 1) * 4 + 3]) || 0; // S時刻
    const gate =
      eew.flag7 === 0 ||
      ((sTime > 0 && (now - sTime) > 4.5) &&
        (this.plum.internalMaxIntensity > 2 ||
          (this.plum.internalMaxIntensity > 0 && this.state.estimatedMagnitude > 0 && this.state.estimatedMagnitude > 3.5)));

    if (!gate) return;

    // 未発表なら更新して終了（原專案: EEW+1 == ""）
    if (eew.reportNo === "") {
      this.ipfUpdate(id, eewOffset, originOffset, source, now);
      return;
    }

    // 陸コード分岐
    const inLand = this.settings.landCodes.has(eew.areaCode);
    const latDiff = Math.abs(source.lat - toNum(eew.lat));
    const lonDiff = Math.abs(source.lon - toNum(eew.lon));
    const depDiff = Math.abs(source.depth - toNum(eew.depth));
    if (inLand) {
      if (latDiff > 0.19 || lonDiff > 0.19 || depDiff > 19) { this.ipfUpdate(id, eewOffset, originOffset, source, now); return; }
    } else {
      if (latDiff > 0.39 || lonDiff > 0.39 || depDiff > 39) { this.ipfUpdate(id, eewOffset, originOffset, source, now); return; }
    }

    // 計算結果差異
    if (toNum(eew.level) < 10 && (Math.abs(this.plum.resultIntensity - toNum(eew.level)) > 0 || Math.abs(this.plum.resultLongPeriod - toNum(eew.longLevel)) > 0)) {
      this.ipfUpdate(id, eewOffset, originOffset, source, now);
      return;
    }

    // M差異
    const mDiff = this.state.estimatedMagnitude - toNum(eew.mag);
    if (mDiff > 0.4 || mDiff < -0.9) {
      this.ipfUpdate(id, eewOffset, originOffset, source, now);
      return;
    }

    // 予想震度join差異
    const newJoin = joinAreas(this.plum.getKishouInternal(id), this.plum.getPredictedLong(id));
    if (("a" + this.state.warnPredJoin) !== ("a" + newJoin)) {
      this.state.warnPredJoin = newJoin;
      this.ipfUpdate(id, eewOffset, originOffset, source, now);
      return;
    }

    // 定時報
    if ((now - this.state.caUpdateTime) > 10) {
      this.ipfUpdate(id, eewOffset, originOffset, source, now);
      return;
    }
  }

  /** 緊急地震速報IPF法予報更新。原專案の手続きを忠実に移植（UI副作用は除く）。 */
  ipfUpdate(id: number, eewOffset: number, originOffset: number, source: IpfSource, now: number): void {
    try {
      this.ipfUpdateCore(id, eewOffset, originOffset, source, now);
    } catch (e) {
      if (!(e instanceof ScriptStop)) throw e;
    }
  }

  private ipfUpdateCore(id: number, eewOffset: number, originOffset: number, source: IpfSource, now: number): void {
    const eew = this.plum.eew[id - 1];
    this.plum.countPredicted(id, now, false);
    this.state.caUpdateTime = now;
    eew.lat = round1(source.lat);
    eew.lon = round1(source.lon);
    eew.depth = Math.round(source.depth / 10) * 10;
    eew.mag = this.state.estimatedMagnitude;
    eew.level = this.plum.resultIntensity;
    eew.flag7 = 0;
    eew.origin = Math.round(source.origin);
    // 2-EEW情報[+13] 追加文字（元実装: 予想発生時刻観測点ごと の長さで判定）
    const predCount = this.hypo.predictedCount;
    const extra = predCount < 2 ? "4" : predCount < 5 ? "3" : predCount < 10 ? "2" : "1";
    // 原專案は join(EEW+13, extra) だが、ここでは mFlag に付与する
    eew.mFlag = String(eew.mFlag ?? "") + extra;
    eew.longLevel = this.plum.resultLongPeriod;

    if (predCount < 2) {
      eew.level = 11;
      eew.longLevel = 0;
    } else if (toNum(eew.level) === 0 && source.depth > 150) {
      eew.level = 10;
      eew.longLevel = 0;
    }

    // EEW計算(読み上げ=not empty => true) — データ更新のみ
    this.plum.eewCalc(id, now);

    // 地名は呼び出し側で解決する（ここでは触らない）

    if (eew.reportNo === "") {
      // 効果音/タブ/発表中フラグは呼び出し側
      eew.reportNo = 15;
    }
    eew.reportNo = 1;
    eew.announced = true;

    const anchor = this.hypo.anchors[id - 1];
    if (anchor) {
      this.plum.predict(id, false, true, now, this.state.estimatedMagnitude, anchor);
    }
    // EEW計算(読み上げ=false)
    this.plum.eewCalc(id, now);

    void eewOffset; void originOffset;
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function toNum(v: number | "" | undefined): number {
  if (v === "" || v === undefined) return 0;
  return Number(v);
}
function joinAreas(a: Float64Array, b: Float64Array): string {
  // Scratch の join はリストを文字列化して連結する。ここでは単純にカンマ結合で安定化。
  let s = "";
  for (let i = 0; i < a.length; i++) { s += (i ? "," : "") + a[i]; }
  s += "|";
  for (let i = 0; i < b.length; i++) { s += (i ? "," : "") + b[i]; }
  return s;
}
