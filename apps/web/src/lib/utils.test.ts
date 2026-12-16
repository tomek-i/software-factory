import { describe, expect, it } from "vitest";
import { labelStyle } from "./utils";

describe("labelStyle", () => {
  it.each(["fbca04", "ffffff", "a2eeef", "FBCA04"])("puts dark text on the light %s", (color) => {
    expect(labelStyle(color)).toEqual({ backgroundColor: `#${color}`, color: "#000000" });
  });

  it.each(["5319e7", "d73a4a", "000000", "0075ca"])("puts white text on the dark %s", (color) => {
    expect(labelStyle(color)).toEqual({ backgroundColor: `#${color}`, color: "#ffffff" });
  });

  // Mid-tones that look dark, but where white text would be below 4.5:1.
  it.each(["808080", "ff0000", "e4572e", "1f9d55"])("puts black text on %s, where white has too little contrast", (color) => {
    expect(labelStyle(color)?.color).toBe("#000000");
  });

  it.each([null, "", "fff", "red", "#d73a4a", "d73a4a00", "d73a4g", "d73a4a\n"])("gives no style for %j", (color) => {
    expect(labelStyle(color)).toBeUndefined();
  });
});
