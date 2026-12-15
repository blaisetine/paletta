import { describe, it, expect } from 'vitest';
import { BubbleCtrl } from '../js/tools/bubbleCtrl.js';
import { sizeMap, sizeStep, valueTool, PaintTool } from '../js/tools/paintTools.js';
import { sizeToSlider, sliderToSize } from '../js/ui/toolPopover.js';
import { Preferences } from '../js/preferences.js';
import { TouchEvent } from '../js/utils.js';

// The size drag of a paint tool, starting at `start` px, with its press at x = 100.
function sizeDrag(start) {
  const b = new BubbleCtrl(0, 1, 64, sizeMap);
  const set = [], shown = [];
  let handler = null;
  b.init((h) => { handler = h; }, () => start, (v) => set.push(v), (v) => shown.push(v));
  const move = (x) => ({ etype: TouchEvent.MOVE, touches: [{ pageX: x, pageY: 0 }] });
  return {
    set, shown,
    begin: (x) => b.onTouch(move(x), { pageX: 100, pageY: 0 }),
    move: (x) => handler(move(x)),
    end: () => handler({ etype: TouchEvent.END }),
    cancel: () => handler({ etype: TouchEvent.CANCEL }),
  };
}

describe('size drag (UI 1)', () => {
  it('no travel keeps the value; 40 px right is x1.25, and back to the press point sets nothing', () => {
    const d = sizeDrag(24);
    d.begin(100);
    d.end();
    expect(d.set).toEqual([]);
    const e = sizeDrag(24);
    e.begin(110);
    e.move(140);
    e.move(100);
    e.end();
    expect(e.shown).toEqual([25, 30, 24, 24]);       // 24 x 1.25^(10/40), x1.25, back, reverted
    expect(e.set).toEqual([]);
  });

  it('the first move already counts from the press point (no jump), and 40 px left is /1.25', () => {
    const d = sizeDrag(30);
    d.begin(60);
    d.end();
    expect(d.set).toEqual([24]);
  });

  it('is kept between 1 and 64, and a cancelled drag sets nothing', () => {
    const up = sizeDrag(24); up.begin(2000); up.end();
    const down = sizeDrag(24); down.begin(-2000); down.end();
    const off = sizeDrag(24); off.begin(180); off.cancel();
    expect([up.set, down.set, off.set, off.shown]).toEqual([[64], [1], [], [38, 24]]);
  });

  it('small sizes get fine control: from 1 px, 400 px of travel reaches 9 and about 750 px reaches 64', () => {
    expect(Math.round(sizeMap(1, 400))).toBe(9);
    expect(Math.round(sizeMap(1, 745))).toBe(64);
    expect(Math.round(sizeMap(4, 40))).toBe(5);
  });
});

describe('size steps, slider and value tool (UI 1)', () => {
  it('a step is x1.25, at least 1 px, within 1 to 64', () => {
    const up = [1]; while (up[up.length - 1] < 64) up.push(sizeStep(up[up.length - 1], 1));
    expect(up).toEqual([1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 25, 31, 39, 49, 61, 64]);
    expect([sizeStep(64, 1), sizeStep(1, -1), sizeStep(30, -1), sizeStep(2, -1)]).toEqual([64, 1, 24, 1]);
  });

  it('the size slider is logarithmic and every size survives a round trip', () => {
    expect([sliderToSize(0), sliderToSize(500), sliderToSize(1000)]).toEqual([1, 8, 64]);
    for (let s = 1; s <= 64; s++) expect(sliderToSize(sizeToSlider(s))).toBe(s);
  });

  it('the popover and the shortcuts change the current tool, or the brush for a tool without opacity', () => {
    expect([PaintTool.BRUSH, PaintTool.PENCIL, PaintTool.ERASER, PaintTool.KNIFE, PaintTool.EYEDROPPER, PaintTool.HANDTOOL].map(valueTool))
      .toEqual([0, 1, 2, 5, 0, 0]);
  });
});

describe('tool.opacity preference (UI 1, per tool)', () => {
  const restore = async (value) => {
    const store = { available: true, getSetting: async (k) => (k === 'tool.opacity' ? value : undefined) };
    return (await new Preferences(store).restore())['tool.opacity'];
  };

  it('accepts a per-tool array; rejects anything else (a single number too)', async () => {
    expect(await restore([100, 50, 30, null, null, 75])).toEqual([100, 50, 30, null, null, 75]);
    expect(await restore(40)).toBeUndefined();
    expect(await restore(400)).toBeUndefined();
    expect(await restore([100, 101])).toBeUndefined();
    expect(await restore(new Array(9).fill(50))).toBeUndefined();
    expect(await restore(['50'])).toBeUndefined();
  });
});
