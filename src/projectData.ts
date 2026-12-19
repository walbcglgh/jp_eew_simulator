import { PlumData } from "../jma2Plum";

type ScratchList = { 0: string; 1: unknown[] } | [string, unknown[]];
type ScratchTarget = { name: string; lists?: Record<string, ScratchList>; variables?: Record<string, unknown> };
type ScratchProject = { targets: ScratchTarget[] };

export interface ProjectStaticData {
  stationLat: number[];
  stationLon: number[];
  intensityLat: number[];
  intensityLon: number[];
  intensityArea: number[];
  intensityAmp: number[];
  longConstants: number[];
  /** 5-陸コード */
  landCodes: (number | string)[];
  /** 7-設定情報 (raw) */
  settingsRaw: unknown[];
  /** 5-設定項目ごと確認する場所 (raw) */
  settingSlots: unknown[];
}

function getList(project: ScratchProject, name: string): unknown[] {
  for (const t of project.targets) {
    const lists = t.lists;
    if (!lists) continue;
    for (const v of Object.values(lists)) {
      const arr = v as unknown[];
      if (arr[0] === name) return (arr[1] as unknown[]) ?? [];
    }
  }
  throw new Error(`list not found: ${name}`);
}

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (v === "" || v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numOrRaw(v: unknown): number | string {
  if (typeof v === "number") return v;
  if (v === "" || v == null) return "";
  const n = Number(v);
  return Number.isFinite(n) ? n : String(v);
}

export function loadStaticFromProject(project: ScratchProject): ProjectStaticData {
  const stationLat = getList(project, "5-JMAEEW観測点緯度").map(num);
  const stationLon = getList(project, "5-JMAEEW観測点経度").map(num);
  const intensityLatAll = getList(project, "5-JMA観測点緯度").map(num);
  const intensityLonAll = getList(project, "5-JMA観測点経度").map(num);
  const intensityArea = getList(project, "5-JMA観測点所属地域").map((v) => num(v) - 1); // 1-based -> 0-based
  const intensityAmp = getList(project, "5-JMA地盤増幅率").map(num);
  const n = intensityArea.length; // 4368
  return {
    stationLat,
    stationLon,
    intensityLat: intensityLatAll.slice(0, n),
    intensityLon: intensityLonAll.slice(0, n),
    intensityArea,
    intensityAmp,
    longConstants: getList(project, "d 長周期用定数").map(num),
    landCodes: getList(project, "5-陸コード").map(numOrRaw),
    settingsRaw: getList(project, "7-設定情報").slice(),
    settingSlots: getList(project, "5-設定項目ごと確認する場所").slice(),
  };
}

/**
 * 静的データ + ランタイム状態から PlumData を組み立てる。
 * detect/measured/decreases は呼び出し側が埋める（初期はゼロ埋め）。
 */
export function createPlumData(staticData: ProjectStaticData, quakeCount: number): PlumData {
  const stations = staticData.stationLat.length;
  const points = staticData.intensityLat.length;
  return {
    stationLat: staticData.stationLat,
    stationLon: staticData.stationLon,
    seaEnabled: false,
    quakeCount,
    actualQuakes: [],
    detectTimes: new Array(stations * quakeCount).fill(""),
    decreases: new Array(stations * quakeCount).fill(0),
    initialDetectIds: new Array(stations).fill(0),
    arrivalFlags: new Array(stations).fill(0),
    intensityLat: staticData.intensityLat,
    intensityLon: staticData.intensityLon,
    intensityArea: staticData.intensityArea,
    intensityAmp: staticData.intensityAmp,
    measuredFrame: new Array(points).fill(0),
    measuredEvent: new Array(points * quakeCount).fill(0),
    decreasesFrame: new Array(stations).fill(0),
    decreasesEvent: new Array(stations * quakeCount).fill(0),
    longConstants: staticData.longConstants,
    combined: false,
  };
}
