
Paletta is digital painting software that simulates oil painting via a proprietary color mixing algorithm.

This software was implemented completly using HTML5, Javascript, and CSS,  and leverages Just-in-time compilation in the browser to deliver hight-speed rendering. 

You can save your art work on your device and also export it on social media. 

The application has support for a traditional mouse input or touch, but you can also use digital styluses including Wacom stylus, Surface pen, and the IPAD pencil with pressure sensitivity.

This was a fun project of mine for teaching my daughter how to mix colors :-).

<img src="paletta.png" style="width:640px;"/>

[click here to draw!](https://blaisetine.github.io/paletta)

## Development

The app runs straight from the repository root as native ES modules; no build step is needed.

```sh
npm install          # dev tools only
npm run dev          # local server (Vite)
npm run check        # lint + typecheck + unit tests + end-to-end smoke test
```

- `npm test`: unit tests (Vitest) for color conversion, blend kernels, strokes/undo and layers.
- `npm run test:e2e`: Playwright smoke test in Chromium (`npx playwright install chromium` once).
- New modules opt into type checking with `// @ts-check`.
