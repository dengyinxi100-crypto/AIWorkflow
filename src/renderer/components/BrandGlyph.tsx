/**
 * 品牌字形「Aw」：与 build/icon.png 使用同一套矢量顶点
 * （scripts/make-icon.py 的 PART_LEFT_LEG / PART_BAR / PART_W）。
 * 配色：A 的黑色笔画 + 白色 w；橙色底板由外层 .brand-mark / .titlebar-mark 提供。
 */
const LEFT_LEG = "105,0 138,0 33,236 0,236";

const BAR = "153,140 89,141 110,166 162,167";

const W_PART = [
  "131,71",
  "164,71",
  "204,196",
  "237,112",
  "280,113",
  "312,189",
  "316,194",
  "353,98",
  "388,97",
  "334,236",
  "299,236",
  "256,140",
  "219,235",
  "184,236",
  "162,167",
  "153,140",
].join(" ");

export function BrandGlyph() {
  return (
    <svg viewBox="0 0 388 236" aria-hidden="true" focusable="false">
      <polygon points={LEFT_LEG} fill="#000000" />
      <polygon points={BAR} fill="#000000" />
      <polygon points={W_PART} fill="#f8f8f8" />
    </svg>
  );
}


