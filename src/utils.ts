/** 震度名稱：對應日本氣象廳震度階級 */
export function getShindoName(intensity: number): string {
  const names = [""]; // 0
  names[1] = "震度1";
  names[2] = "震度2";
  names[3] = "震度3";
  names[4] = "震度4";
  names[5] = "震度5弱";
  names[6] = "震度5強";
  names[7] = "震度6弱";
  names[8] = "震度6強";
  names[9] = "震度7";
  names[10] = "震度未確定";
  names[11] = "震度非表示";
  return names[intensity] || "";
}

/** 根據地名コード獲取地區名稱（對應 map細分,縣 列舉） */
export function getAreaName(code: number | string): string {
  const areaNames: Record<number | string, string> = {
    "1": "北海道地方",
    "2": "東北地方",
    "3": "北陸地方",
    "4": "関東甲信地方",
    "5": "小笠原地方",
    "6": "東海地方",
    "7": "近畿地方",
    "8": "中国地方",
    "9": "四国地方",
    "10": "九州地方",
    "11": "沖縄地方",
    // 細分區域 (1-188 對應 5-陸コード)
    "100": "北海道",
    "101": "青森縣",
    "102": "岩手縣",
    "105": "宮城縣",
    "106": "秋田縣",
    "107": "山形縣",
    "110": "福島縣",
    "115": "茨城縣",
    "116": "栃木縣",
    "117": "群馬縣",
    "119": "埼玉縣",
    "120": "千葉縣",
    "121": "東京都",
    "122": "神奈川縣",
    "125": "新潟縣",
  };
  return areaNames[code] || String(code);
}

/** 根據 alarm 與長周期資訊生成警報文字 */
export function getAlertText(rec: { announced: boolean; level: number; longLevel: number; mag: number | string | ""; magFlag?: string }): string {
  if (!rec.announced) return "未發表";
  const levelName = getShindoName(rec.level);
  const magStr = rec.mag !== "" && rec.mag !== undefined ? String(rec.mag) : "M未定";
  const longStr = rec.longLevel > 0 ? `長周期級 ${rec.longLevel}` : "";
  let info = `震度${levelName} ${magStr}`;
  if (longStr) info += ` ${longStr}`;
  // mFlag 判斷
  const mFlag = rec.magFlag;
  if (mFlag) {
    if (mFlag.endsWith("1")) info += "（震源情報更新）";
    if (mFlag.endsWith("2")) info += "（震源情報再計算）";
    if (mFlag.endsWith("3")) info += "（震源情報大幅更新）";
    if (mFlag.endsWith("4")) info += "（予想震度更新）";
  }
  return info;
}
