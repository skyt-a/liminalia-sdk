import type { UiConfig } from "@liminalia/lang";

const GRADES: NonNullable<UiConfig["backgroundGrades"]> = {
  morning: { brightness: 114, saturation: 83, contrast: 91, sepia: 12 },
  dusk: { brightness: 81, saturation: 110, contrast: 105, sepia: 35, hue: -14 },
  night: { brightness: 44, saturation: 70, contrast: 108, sepia: 40, hue: 156 },
};

/** 画像だけに掛かるので、立ち絵や文字の色を変えずに背景を使い回せる。 */
export function backgroundGrade(name: string | undefined, ui: UiConfig | undefined): string {
  if (!name || name === "none") return "";
  const overrides = ui?.backgroundGrades;
  const grade = overrides && Object.hasOwn(overrides, name) ? overrides[name] : Object.hasOwn(GRADES, name) ? GRADES[name] : undefined;
  if (!grade) return "";
  const values = [
    ["brightness", grade.brightness, 0, 200, "%"],
    ["saturate", grade.saturation, 0, 200, "%"],
    ["contrast", grade.contrast, 0, 200, "%"],
    ["sepia", grade.sepia, 0, 100, "%"],
    ["hue-rotate", grade.hue, -180, 180, "deg"],
    ["blur", grade.blur, 0, 16, "px"],
  ] as const;
  return values.flatMap(([key, value, min, max, unit]) => typeof value === "number" && Number.isFinite(value) ? [`${key}(${Math.max(min, Math.min(max, value))}${unit})`] : []).join(" ");
}
